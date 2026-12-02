import { randomUUID } from "node:crypto";
import {
  now as currentTime,
  type StateStore,
} from "@server/core/orchestrator-state";
import { quietGit } from "@server/core/harness-runtime/phases/pr/pr-sync.js";
import { type EpochIntegrationError, recordEpochCompletedEffect } from "./epoch-integration.js";
import { Console, Data, Effect, Result, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run"
import { invariant } from "@server/core/shared/invariant"
import { fromResultSync, transact } from "./transact.js";

export const PendingIntegrationRecord = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  parentSha: Schema.mutableKey(Schema.String),
  messageMarker: Schema.mutableKey(Schema.String),
  createdAt: Schema.mutableKey(Schema.String),
  attempt: Schema.mutableKey(Schema.Number),
  status: Schema.mutableKey(Schema.Literals(["prepared", "failed"])),
  failureReason: Schema.mutableKey(Schema.NullOr(Schema.String)),
  failedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type PendingIntegrationRecord = typeof PendingIntegrationRecord.Type

export const PreparePendingIntegrationInput = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  parentSha: Schema.mutableKey(Schema.String),
  createdAt: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type PreparePendingIntegrationInput = typeof PreparePendingIntegrationInput.Type

export const ReconciledPendingIntegration = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  commitSha: Schema.mutableKey(Schema.String),
  attempt: Schema.mutableKey(Schema.Number)
})
export type ReconciledPendingIntegration = typeof ReconciledPendingIntegration.Type

export const PendingIntegrationReconciliationResult = Schema.Struct({
  completed: Schema.mutableKey(Schema.mutable(Schema.Array(ReconciledPendingIntegration)))
})
export type PendingIntegrationReconciliationResult = typeof PendingIntegrationReconciliationResult.Type

export const PendingIntegrationRetryState = Schema.Union([Schema.Struct({ status: Schema.mutableKey(Schema.Literal("none")) }), Schema.Struct({ status: Schema.mutableKey(Schema.Literal("failed")), pending: Schema.mutableKey(PendingIntegrationRecord) }), Schema.Struct({ status: Schema.mutableKey(Schema.Literal("completed")), completed: Schema.mutableKey(ReconciledPendingIntegration) })])
export type PendingIntegrationRetryState = typeof PendingIntegrationRetryState.Type

/** A pending integration command was refused: a blank or multi-line identity, a mismatched run or attempt, or a missing commit. */
export class PendingIntegrationError extends Data.TaggedError("PendingIntegrationError")<{ readonly message: string }> {}

const pendingError = (message: string) => Result.fail(new PendingIntegrationError({ message }));

function requiredIdentity(value: string, label: string): Result.Result<string, PendingIntegrationError> {
  const normalized = value.trim();
  if (!normalized) return pendingError(`${label} is required`);
  if (/\r|\n/.test(normalized)) return pendingError(`${label} must be one line`);
  return Result.succeed(normalized);
}

function rowToPendingIntegration(row: Record<string, unknown>): PendingIntegrationRecord {
  return {
    runId: String(row.run_id),
    epochId: String(row.epoch_id),
    branch: String(row.branch),
    parentSha: String(row.parent_sha),
    messageMarker: String(row.message_marker),
    createdAt: String(row.created_at),
    attempt: Number(row.attempt ?? 1),
    status: String(row.status ?? "prepared") === "failed" ? "failed" : "prepared",
    failureReason: row.failure_reason == null ? null : String(row.failure_reason),
    failedAt: row.failed_at == null ? null : String(row.failed_at),
  };
}

/** Stable trailer used to identify an epoch integration commit after a crash. */
export function epochIntegrationMarker(epochId: string): string {
  return runSync(Effect.fromResult(integrationMarker(epochId)));
}

const integrationMarker = (epochId: string): Result.Result<string, PendingIntegrationError> =>
  requiredIdentity(epochId, "epochId").pipe(Result.map((id) => `Epoch-Integration: ${id}`));

/** Adds the stable epoch trailer without changing the human-readable subject. */
export function epochIntegrationCommitMessage(subject: string, epochId: string): string {
  return runSync(Effect.fromResult(Result.gen(function* () {
    const normalizedSubject = subject.trim();
    if (!normalizedSubject) return yield* pendingError("integration commit subject is required");
    return `${normalizedSubject}\n\n${yield* integrationMarker(epochId)}`;
  })));
}

/**
 * Durably records the pre-commit identity in a transaction that completes
 * before the target repository's integration commit is attempted.
 */
export function preparePendingIntegration(
  store: StateStore,
  input: PreparePendingIntegrationInput,
): PendingIntegrationRecord {
  return runSync(preparePendingIntegrationEffect(store, input));
}

export const preparePendingIntegrationEffect = (
  store: StateStore,
  input: PreparePendingIntegrationInput,
): Effect.Effect<PendingIntegrationRecord, PendingIntegrationError | Rejected> => Effect.gen(function* () {
  const proposed = {
    runId: yield* Effect.fromResult(requiredIdentity(input.runId, "runId")),
    epochId: yield* Effect.fromResult(requiredIdentity(input.epochId, "epochId")),
    branch: yield* Effect.fromResult(requiredIdentity(input.branch, "branch")),
    parentSha: yield* Effect.fromResult(requiredIdentity(input.parentSha, "parentSha")),
    messageMarker: yield* Effect.fromResult(integrationMarker(input.epochId)),
    createdAt: input.createdAt ?? currentTime(),
  };
  return yield* transact(store.db, () => Result.gen(function* () {
    const existingRow = store.db
      .query("SELECT * FROM pending_integrations WHERE epoch_id = ?")
      .get(proposed.epochId) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = rowToPendingIntegration(existingRow);
      if (existing.runId !== proposed.runId) {
        return yield* pendingError(
          `Pending integration epoch ${proposed.epochId} belongs to run ${existing.runId}, not ${proposed.runId}`,
        );
      }
      if (existing.status === "prepared") {
        if (
          existing.branch !== proposed.branch ||
          existing.parentSha !== proposed.parentSha ||
          existing.messageMarker !== proposed.messageMarker
        ) {
          return yield* pendingError(
            `Pending integration ${proposed.epochId} attempt ${existing.attempt} is already prepared with different git identity`,
          );
        }
        return existing;
      }
      const result = store.db
        .query(
          `UPDATE pending_integrations
           SET branch = ?, parent_sha = ?, message_marker = ?, created_at = ?,
               attempt = attempt + 1, status = 'prepared', failure_reason = NULL, failed_at = NULL
           WHERE epoch_id = ? AND run_id = ? AND attempt = ? AND status = 'failed'`,
        )
        .run(
          proposed.branch,
          proposed.parentSha,
          proposed.messageMarker,
          proposed.createdAt,
          proposed.epochId,
          proposed.runId,
          existing.attempt,
        );
      // The failed attempt was read in this same IMMEDIATE transaction, so the guarded update cannot miss.
      invariant(result.changes === 1, `Pending integration ${proposed.epochId} changed while preparing its retry`);
    } else {
      store.db
        .query(
          `INSERT INTO pending_integrations (
             epoch_id, run_id, branch, parent_sha, message_marker, created_at,
             attempt, status, failure_reason, failed_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 'prepared', NULL, NULL)`,
        )
        .run(
          proposed.epochId,
          proposed.runId,
          proposed.branch,
          proposed.parentSha,
          proposed.messageMarker,
          proposed.createdAt,
        );
    }
    const row = store.db
      .query("SELECT * FROM pending_integrations WHERE epoch_id = ?")
      .get(proposed.epochId) as Record<string, unknown>;
    return rowToPendingIntegration(row);
  }));
});

/** Atomically retains a failed attempt and closes its matching epoch boundary. */
export function recordPendingIntegrationFailure(
  store: StateStore,
  input: { runId: string; epochId: string; attempt: number; reason: string; occurredAt?: string },
): PendingIntegrationRecord {
  return runSync(recordPendingIntegrationFailureEffect(store, input));
}

export const recordPendingIntegrationFailureEffect = (
  store: StateStore,
  input: { runId: string; epochId: string; attempt: number; reason: string; occurredAt?: string },
): Effect.Effect<PendingIntegrationRecord, PendingIntegrationError | Rejected> => Effect.gen(function* () {
  const runId = yield* Effect.fromResult(requiredIdentity(input.runId, "runId"));
  const epochId = yield* Effect.fromResult(requiredIdentity(input.epochId, "epochId"));
  const reason = yield* Effect.fromResult(requiredIdentity(input.reason, "failure reason"));
  const occurredAt = input.occurredAt ?? currentTime();
  return yield* transact(store.db, () => Result.gen(function* () {
    const pendingRow = store.db
      .query("SELECT * FROM pending_integrations WHERE run_id = ? AND epoch_id = ?")
      .get(runId, epochId) as Record<string, unknown> | undefined;
    if (!pendingRow) return yield* pendingError(`Pending integration not found for run ${runId}, epoch ${epochId}`);
    const pending = rowToPendingIntegration(pendingRow);
    if (pending.status === "failed") {
      if (pending.attempt !== input.attempt) {
        return yield* pendingError(`Pending integration ${epochId} is already failed at attempt ${pending.attempt}`);
      }
      return pending;
    }
    if (pending.attempt !== input.attempt) {
      return yield* pendingError(
        `Pending integration ${epochId} attempt mismatch: expected ${input.attempt}, found ${pending.attempt}`,
      );
    }
    const epoch = store.db
      .query("SELECT run_id FROM epochs WHERE id = ?")
      .get(epochId) as { run_id: string } | undefined;
    if (epoch && epoch.run_id !== runId) {
      return yield* pendingError(`Epoch ${epochId} belongs to run ${epoch.run_id}, not ${runId}`);
    }
    if (epoch) {
      const epochResult = store.db
        .query(
          `UPDATE epochs
           SET status = 'error', boundary_status = 'integration_commit_failed',
               routing_summary_json = ?, closed_at = COALESCE(closed_at, ?)
           WHERE id = ? AND run_id = ?`,
        )
        .run(JSON.stringify({ integration_failure: reason, attempt: input.attempt }), occurredAt, epochId, runId);
      // The epoch row was read in this same transaction with this run.
      invariant(epochResult.changes === 1, `Failed to close epoch ${epochId} for run ${runId}`);
    }
    const result = store.db
      .query(
        `UPDATE pending_integrations
         SET status = 'failed', failure_reason = ?, failed_at = ?
         WHERE run_id = ? AND epoch_id = ? AND attempt = ? AND status = 'prepared'`,
      )
      .run(reason, occurredAt, runId, epochId, input.attempt);
    // The prepared attempt was read in this same IMMEDIATE transaction, so the guarded update cannot miss.
    invariant(result.changes === 1, `Pending integration ${epochId} changed while recording failure`);
    const updated = store.db
      .query("SELECT * FROM pending_integrations WHERE run_id = ? AND epoch_id = ?")
      .get(runId, epochId) as Record<string, unknown>;
    return rowToPendingIntegration(updated);
  }));
});

export function listPendingIntegrations(
  store: StateStore,
  selector: { runId?: string } = {},
): PendingIntegrationRecord[] {
  return runSync(listPendingIntegrationsEffect(store, selector));
}

const listPendingIntegrationsEffect = (
  store: StateStore,
  selector: { runId?: string },
): Effect.Effect<PendingIntegrationRecord[], PendingIntegrationError | Rejected> => fromResultSync(() => Result.gen(function* () {
  const rows = (selector.runId
    ? store.db
        .query("SELECT * FROM pending_integrations WHERE run_id = ? ORDER BY created_at, epoch_id")
        .all(yield* requiredIdentity(selector.runId, "runId"))
    : store.db.query("SELECT * FROM pending_integrations ORDER BY created_at, epoch_id").all()) as Array<
    Record<string, unknown>
  >;
  return rows.map(rowToPendingIntegration);
}));

/** The branch tip holding this epoch's integration commit, or null; git runs through quietGit (harness-runtime). */
const findIntegrationCommit = (repoRoot: string, pending: PendingIntegrationRecord) =>
  fromResultSync(() => findIntegrationCommitSync(repoRoot, pending));

const findIntegrationCommitSync = (repoRoot: string, pending: PendingIntegrationRecord) => Result.gen(function* () {
  if (!/^[0-9a-fA-F]{40,64}$/.test(pending.parentSha)) return null;
  const marker = yield* integrationMarker(pending.epochId);
  if (pending.messageMarker !== marker) {
    return yield* pendingError(
      `Pending integration ${pending.epochId} has invalid message marker ${JSON.stringify(pending.messageMarker)}`,
    );
  }
  const branchCheck = quietGit(repoRoot, ["check-ref-format", "--branch", pending.branch]);
  if (branchCheck.exitCode !== 0) return null;
  const parent = quietGit(repoRoot, ["rev-parse", "--verify", `${pending.parentSha}^{commit}`]);
  if (parent.exitCode !== 0) return null;
  const tip = quietGit(repoRoot, ["rev-parse", "--verify", `${pending.branch}^{commit}`]);
  if (tip.exitCode !== 0) return null;
  const branchTip = tip.stdout.trim();
  const revisions = quietGit(repoRoot, ["rev-list", `${pending.parentSha}..${branchTip}`]);
  if (revisions.exitCode !== 0) return null;
  for (const commitSha of revisions.stdout.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)) {
    const message = quietGit(repoRoot, ["show", "-s", "--format=%B", commitSha]);
    if (message.exitCode !== 0) continue;
    // The marker proves that this epoch's integration landed. Later commits
    // (for example confirmation reverts) also belong to the boundary, so the
    // reconciled lineage advances to the current branch tip.
    if (message.stdout.split(/\r?\n/).some((line) => line.trimEnd() === marker)) return branchTip;
  }
  return null;
});

/** Retains the missing commit as a failed attempt, logs it, and fails with its reason. */
const failMissingIntegration = (store: StateStore, pending: PendingIntegrationRecord, occurredAt: string) => Effect.gen(function* () {
  const message =
    `Pending integration commit not found for run ${pending.runId}, epoch ${pending.epochId}: ` +
    `expected marker ${JSON.stringify(pending.messageMarker)} on ${pending.parentSha}..${pending.branch}`;
  yield* recordPendingIntegrationFailureEffect(store, {
    runId: pending.runId,
    epochId: pending.epochId,
    attempt: pending.attempt,
    reason: message,
    occurredAt,
  });
  yield* Console.error(`[pending-integration] ${message}`);
  return yield* new PendingIntegrationError({ message });
});

const reconcilePreparedIntegration = (
  store: StateStore,
  pending: PendingIntegrationRecord,
  occurredAt: string,
  failWhenMissing = true,
): Effect.Effect<ReconciledPendingIntegration | null, PendingIntegrationError | EpochIntegrationError | Rejected> => Effect.gen(function* () {
  const run = yield* fromSync(() => store.db
    .query("SELECT game_id, game_repo_root FROM runs WHERE id = ?")
    .get(pending.runId) as { game_id: string | null; game_repo_root: string | null } | null);
  const repoRoot = run?.game_repo_root?.trim();
  const commitSha = repoRoot ? yield* findIntegrationCommit(repoRoot, pending) : null;
  if (!commitSha) {
    if (failWhenMissing) return yield* failMissingIntegration(store, pending, occurredAt);
    return null;
  }

  const gameId = run?.game_id;
  yield* recordEpochCompletedEffect(store, {
    ...(gameId ? { gameId } : {}),
    epochId: pending.epochId,
    runId: pending.runId,
    integrationCommit: commitSha,
    commandId: `command-reconcile-epoch-integration-${randomUUID()}`,
    correlationId: pending.runId,
    spanId: `span-${randomUUID()}`,
    actor: "runner",
    occurredAt,
  });
  return { runId: pending.runId, epochId: pending.epochId, commitSha, attempt: pending.attempt };
});

/** Reconciles one retained attempt before a scheduler/manual boundary retry. */
export function reconcilePendingIntegrationAttempt(
  store: StateStore,
  input: { runId: string; epochId: string; now?: string },
): PendingIntegrationRetryState {
  return runSync(reconcilePendingIntegrationAttemptEffect(store, input));
}

const reconcilePendingIntegrationAttemptEffect = (
  store: StateStore,
  input: { runId: string; epochId: string; now?: string },
): Effect.Effect<PendingIntegrationRetryState, PendingIntegrationError | EpochIntegrationError | Rejected> => Effect.gen(function* () {
  const runId = yield* Effect.fromResult(requiredIdentity(input.runId, "runId"));
  const epochId = yield* Effect.fromResult(requiredIdentity(input.epochId, "epochId"));
  const row = yield* fromSync(() => store.db
    .query("SELECT * FROM pending_integrations WHERE run_id = ? AND epoch_id = ?")
    .get(runId, epochId) as Record<string, unknown> | undefined);
  if (!row) return { status: "none" } as const;
  const pending = rowToPendingIntegration(row);
  if (pending.status === "failed") {
    const completed = yield* reconcilePreparedIntegration(store, pending, input.now ?? currentTime(), false);
    return completed ? { status: "completed", completed } as const : { status: "failed", pending } as const;
  }
  const completed = yield* reconcilePreparedIntegration(store, pending, input.now ?? currentTime());
  // With failWhenMissing, a missing commit fails above instead of returning null.
  invariant(completed, `Prepared integration ${epochId} was not reconciled`);
  return {
    status: "completed",
    completed,
  } as const;
});

/**
 * Reconciles prepared integration commits. Found commits use the same
 * epoch-completion transaction as the live path; missing prepared commits
 * atomically become retained failure evidence with a failed epoch boundary.
 */
export function reconcilePendingIntegrations(
  store: StateStore,
  options: { runId?: string; now?: string } = {},
): PendingIntegrationReconciliationResult {
  return runSync(Effect.gen(function* () {
    const completed: ReconciledPendingIntegration[] = [];
    for (const pending of yield* listPendingIntegrationsEffect(store, options)) {
      const reconciled = yield* reconcilePreparedIntegration(
        store,
        pending,
        options.now ?? currentTime(),
        pending.status === "prepared",
      );
      if (reconciled) completed.push(reconciled);
    }
    return { completed };
  }));
}
