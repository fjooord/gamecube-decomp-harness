import { getHarnessStateEffect, transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import { immediateTransactionEffect, type StateStore } from "@server/core/orchestrator-state";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** Sync publication was refused: the harness, run head or save point disagrees with the Sync, or a replay conflicts. */
export class HarnessSyncPublicationError extends Data.TaggedError("HarnessSyncPublicationError")<{ readonly message: string }> {}

const publicationError = (message: string) => new HarnessSyncPublicationError({ message });

interface PublishHarnessEpochSyncInput {
  gameId: string; runId: string; epochId: string; priorHead: string; head: string; upstream: string; savePointId: string;
}

/** Publish verified Sync evidence and the run head together. Git validation precedes this transaction. */
export function publishHarnessEpochSync(store: StateStore, input: PublishHarnessEpochSyncInput): void {
  runSync(publishHarnessEpochSyncEffect(store, input));
}

/**
 * One transaction: BEGIN IMMEDIATE (it writes), or the caller's open
 * transaction, where `db.transaction` opened a deferred one.
 */
export const publishHarnessEpochSyncEffect = (store: StateStore, input: PublishHarnessEpochSyncInput) =>
  immediateTransactionEffect(store.db, Effect.gen(function* () {
    const current = yield* getHarnessStateEffect(store.db, input.gameId);
    if (!current) return yield* publicationError(`Harness missing for ${input.gameId}`);
    const syncId = `epoch-sync:${input.epochId}`;
    const recorded = yield* fromSync(() => store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?")
      .get(input.gameId, syncId) as { payload_json: string } | null);
    if (recorded) {
      const prior = yield* fromSync(() => JSON.parse(recorded.payload_json));
      if (prior.runId !== input.runId || prior.epochId !== input.epochId || prior.source?.resulting_head !== input.head || prior.source?.accepted_upstream !== input.upstream || prior.evidence?.save_point_id !== input.savePointId) {
        return yield* publicationError(`Conflicting Sync replay for ${syncId}`);
      }
      // A later epoch may already have advanced the harness and run. Replaying
      // this completed boundary must never move either head back.
      return;
    }
    if (current.history.run_id !== input.runId || current.source.head !== input.priorHead) return yield* publicationError(`Sync publication ownership or head changed for ${syncId}`);
    const run = yield* fromSync(() => store.db.query("SELECT game_id, head_revision, revision FROM runs WHERE id = ?").get(input.runId) as { game_id: string; head_revision: string | null; revision: number } | null);
    if (!run || run.game_id !== input.gameId || run.head_revision !== input.priorHead) return yield* publicationError(`Run head disagrees with Sync base for ${syncId}`);
    const savePoint = yield* fromSync(() => store.db.query("SELECT run_id, commit_sha, report_path, payload_json FROM save_points WHERE id = ?").get(input.savePointId) as { run_id: string; commit_sha: string; report_path: string | null; payload_json: string } | null);
    if (!savePoint || savePoint.run_id !== input.runId || savePoint.commit_sha !== input.head || !savePoint.report_path) return yield* publicationError(`Sync evidence missing or mismatched for ${syncId}`);
    const evidence = yield* fromSync(() => JSON.parse(savePoint.payload_json));
    yield* transitionHarnessStateEffect(store.db, {
      gameId: input.gameId, expectedRevision: current.identity.revision, commandId: syncId,
      patch: {
        source: { head: input.head, upstream_revision: input.upstream },
        readiness: { build: "ready", evidence: "ready", sources: "ready" },
        execution: { workflow: "none", status: current.execution.desired === "paused" ? "paused" : "idle", blockers: [] },
        history: { sync_id: syncId, save_point_id: input.savePointId },
      },
      boundary: { eventId: syncId, kind: "sync_completed", outcome: input.head === input.priorHead ? "no_source_change" : "source_changed",
        runId: input.runId, epochId: input.epochId, syncId,
        evidence: { save_point_id: input.savePointId, report: savePoint.report_path, freshness: "valid", measures: evidence.measures ?? {},
          section_measures: evidence.section_measures ?? {}, source_manifests: evidence.source_manifests ?? [] } },
    });
    const changed = yield* fromSync(() => store.db.query("UPDATE runs SET head_revision = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND head_revision = ?")
      .run(input.head, input.runId, run.revision, input.priorHead));
    if (changed.changes !== 1) return yield* publicationError(`Run publication conflict for ${syncId}`);
  }));
