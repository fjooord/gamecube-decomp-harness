import { immediateTransactionEffect } from "@server/core/orchestrator-state";
import { getDispatchStateEffect } from "@server/core/harness-state";
import { getHarnessStateEffect, transitionHarnessStateEffect, type HarnessState, type TransitionHarnessStateInput } from "@server/core/harness-state/state.js";
import { getNonTerminalSyncForGame } from "@server/core/harness-runtime/phases/sync/state.js";
import { activeClaimsForRun, type StateStore } from "@server/core/harness-runtime/run-state";
import { getRunEffect, transitionRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import type { RunRecord } from "@server/core/shared/types";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** A run retirement was refused: missing input, a revision conflict, a foreign run, or live work. */
export class RunRetirementError extends Data.TaggedError("RunRetirementError")<{ readonly message: string }> {}

const retirementError = (message: string) => new RunRetirementError({ message });

// RetireHarnessRunInput stays a TypeScript type: it uses the imported type StateStore.
export interface RetireHarnessRunInput {
  store: StateStore;
  gameId: string;
  runId: string;
  expectedRevision: number;
  commandId: string;
  reason: string;
  /** Whether a managed scheduler process is live for this game's state dir. */
  processActive: boolean;
}

// RetireHarnessRunResult stays a TypeScript type: it uses the imported type HarnessState.
export interface RetireHarnessRunResult {
  harness: HarnessState;
  run: RunRecord;
}

const RETIRABLE_STATUSES = new Set(["paused", "failed", "completed", "cancelled"]);

/**
 * Detach a settled Run from the harness so the next Run request creates a fresh
 * Run with new immutable settings. The run row, its epochs and save points stay
 * intact; a paused or failed run settles to completed (every epoch completed)
 * or cancelled. Revision-checked and idempotent by commandId.
 */
export function retireHarnessRun(input: RetireHarnessRunInput): RetireHarnessRunResult {
  return runSync(retireHarnessRunEffect(input));
}

export const retireHarnessRunEffect = (input: RetireHarnessRunInput) => Effect.gen(function* () {
  const { store, gameId, runId, commandId } = input;
  const reason = input.reason?.trim();
  if (!gameId?.trim() || !runId?.trim() || !commandId?.trim() || !reason) {
    return yield* retirementError("Run retirement requires gameId, runId, commandId and reason");
  }
  return yield* immediateTransactionEffect(store.db, Effect.gen(function* () {
    const epochs = yield* fromSync(() => store.db.query("SELECT id, status FROM epochs WHERE run_id = ? ORDER BY ordinal ASC")
      .all(runId) as Array<{ id: string; status: string }>);
    const epochsCompleted = epochs.length > 0 && epochs.every((epoch) => epoch.status === "completed");
    const lastEpochId = epochs.at(-1)?.id ?? null;
    const harnessInput: TransitionHarnessStateInput = {
      gameId, expectedRevision: input.expectedRevision, commandId,
      patch: { history: { run_id: null, epoch_id: null } },
      boundary: {
        eventId: `harness-run-retired-${commandId}`, kind: "operator", outcome: "run_retired", runId, epochId: lastEpochId,
        evidence: { run_id: runId, reason, last_epoch_id: lastEpochId, epoch_count: epochs.length, epochs_completed: epochsCompleted },
      },
    };
    // A retried command replays the recorded harness result without touching the run again.
    if (yield* fromSync(() => store.db.query("SELECT 1 FROM harness_commands WHERE game_id = ? AND command_id = ?").get(gameId, commandId))) {
      const harness = yield* transitionHarnessStateEffect(store.db, harnessInput);
      const run = yield* getRunEffect(store, runId);
      if (!run) return yield* retirementError(`Run ${runId} does not belong to ${gameId}`);
      return { harness, run };
    }
    const harness = yield* getHarnessStateEffect(store.db, gameId);
    if (!harness) return yield* retirementError(`Harness is not initialized for ${gameId}`);
    if (harness.identity.revision !== input.expectedRevision) {
      return yield* retirementError(`Harness revision conflict: expected ${input.expectedRevision}, found ${harness.identity.revision}`);
    }
    if (harness.history.run_id !== runId) return yield* retirementError(`Run ${runId} is not the harness run (${harness.history.run_id ?? "none"})`);
    const run = yield* getRunEffect(store, runId);
    if (!run || run.gameId !== gameId) return yield* retirementError(`Run ${runId} does not belong to ${gameId}`);
    const blockers: string[] = [];
    if (harness.execution.desired !== "paused") blockers.push("harness desired state is not paused");
    if (harness.execution.workflow !== "none" || harness.execution.status === "active") blockers.push(`harness workflow ${harness.execution.workflow} is ${harness.execution.status}`);
    const dispatch = yield* getDispatchStateEffect(store, gameId);
    if (dispatch?.active_workflow) blockers.push(`${dispatch.active_workflow.kind} workflow ${dispatch.active_workflow.workflow_id} holds the dispatch lease`);
    if (dispatch?.queued_dispatch_requests.length) blockers.push("dispatch requests are queued");
    const openSync = yield* fromSync(() => getNonTerminalSyncForGame(store, gameId));
    if (openSync) blockers.push(`Sync ${openSync.sync_id} is ${openSync.status}`);
    const claims = yield* fromSync(() => activeClaimsForRun(store, runId));
    if (claims.length) blockers.push(`${claims.length} active claim(s)`);
    if (input.processActive) blockers.push("a managed scheduler process is live");
    if (!RETIRABLE_STATUSES.has(run.status)) blockers.push(`run status ${run.status} cannot be retired`);
    if (blockers.length) return yield* retirementError(`Run ${runId} cannot be retired: ${blockers.join("; ")}`);

    let settled: RunRecord = run;
    if (run.status === "paused" && epochsCompleted) {
      settled = yield* transitionRunEffect(store, runId, {
        actor: "operator", commandId: `${commandId}:run-completed`, correlationId: runId,
        eventType: "run.completed", expectedRevision: run.revision,
        patch: { status: "completed", stopRequest: null, terminalReason: reason }, payload: {},
      });
    } else if (run.status === "paused" || run.status === "failed") {
      settled = yield* transitionRunEffect(store, runId, {
        actor: "operator", commandId: `${commandId}:run-cancelled`, correlationId: runId,
        eventType: "run.cancelled", expectedRevision: run.revision,
        patch: { status: "cancelled", stopRequest: null, terminalReason: reason }, payload: { cancellation_reason: reason },
      });
    }
    const retired: RetireHarnessRunResult = { harness: yield* transitionHarnessStateEffect(store.db, harnessInput), run: settled };
    return retired;
  }));
});
