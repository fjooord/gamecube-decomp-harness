import type { Database } from "bun:sqlite";
import { Data, Effect } from "effect";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { invariant } from "@server/core/shared/invariant";
import { immediateTransactionEffect } from "../../transaction.js";
import {
  getHarnessStateEffect,
  type HarnessState,
  type HarnessStateError,
  initializeHarnessStateEffect,
  type InitializeHarnessStateInput,
  transitionHarnessStateEffect,
} from "@server/core/harness-state/state.js";

/** The legacy owner cannot be imported as it stands. */
export class LegacyImportError extends Data.TaggedError("LegacyImportError")<{ readonly message: string }> {}

const fail = (message: string) => new LegacyImportError({ message });

/** Explicit ownership cutover. All legacy rows remain a recovery checkpoint. Never called by a read or schema migration. */
export const importLegacyHarnessEffect = (
  db: Database,
  input: InitializeHarnessStateInput & { reconciledHead?: string | undefined },
): Effect.Effect<HarnessState, LegacyImportError | HarnessStateError | Rejected> =>
  immediateTransactionEffect(db, Effect.gen(function* () {
    const checkpoint = yield* fromSync(() => db.query("SELECT command_id, checkpoint_json FROM harness_legacy_imports WHERE game_id = ?").get(input.gameId) as { command_id: string; checkpoint_json: string } | null);
    if (checkpoint) {
      if (checkpoint.command_id !== input.commandId) return yield* fail("Legacy harness was already imported by another command");
      const prior = (yield* fromSync(() => JSON.parse(checkpoint.checkpoint_json))).input;
      if (prior.worktree !== input.worktree || prior.configurationRevision !== input.configurationRevision || prior.harnessId !== input.harnessId) {
        return yield* fail("Legacy import command was reused with different input");
      }
      const existing = yield* getHarnessStateEffect(db, input.gameId);
      // The checkpoint row is written in the same transaction as the harness state it names.
      invariant(existing, `Imported harness state is missing for ${input.gameId}`);
      return existing;
    }
    const cycles = yield* fromSync(() => db.query("SELECT * FROM cycles WHERE game_id = ? ORDER BY created_at, id").all(input.gameId) as Array<Record<string, unknown>>);
    const active = cycles.filter(cycle => ["active", "blocked", "closing"].includes(String(cycle.status)));
    if (active.length > 1) return yield* fail("Multiple legacy owners require reconciliation before import");
    const owner = active[0] ?? cycles.at(-1);
    if (!owner) return yield* fail(`No legacy history for ${input.gameId}`);
    if (input.harnessId && input.harnessId !== owner.cycle_uuid) return yield* fail("Legacy import must preserve the existing harness identity");
    const lease = yield* fromSync(() => db.query("SELECT active_workflow_json FROM dispatch_state WHERE game_id = ?").get(input.gameId) as { active_workflow_json: string | null } | null);
    if (lease?.active_workflow_json) return yield* fail("Settle the dispatch lease before importing legacy ownership");
    const upstreamAnchors = yield* fromSync(() => db.query("SELECT * FROM game_upstream_anchors WHERE game_id = ?").all(input.gameId) as Array<Record<string, unknown>>);
    const upstreamAnchor = upstreamAnchors.find(anchor => anchor.cycle_uuid === owner.cycle_uuid);
    const latestEpoch = owner.active_run_id ? yield* fromSync(() => db.query("SELECT id FROM epochs WHERE run_id = ? ORDER BY ordinal DESC, id DESC LIMIT 1").get(String(owner.active_run_id)) as { id: string } | null) : null;
    const now = input.now ?? new Date().toISOString();
    const state = yield* initializeHarnessStateEffect(db, { ...input, harnessId: String(owner.cycle_uuid) });
    const timeline = yield* fromSync(() => db.query("SELECT t.* FROM cycle_timeline_entries t JOIN cycles c ON c.cycle_uuid = t.cycle_uuid WHERE c.game_id = ? ORDER BY t.id").all(input.gameId) as Array<{ id: number; cycle_uuid: string; entry_kind: string; entry_id: string; occurred_at: string; payload_json: string; caused_by_event_id: string | null }>);
    const { cursor, savePointId } = yield* fromSync(() => {
      let cursor = 0;
      let savePointId: string | null = null;
      for (const entry of timeline) {
        const eventId = `legacy-timeline:${entry.cycle_uuid}:${entry.id}`;
        const result = db.query("INSERT INTO harness_timeline_entries(game_id,harness_id,event_id,command_id,kind,occurred_at,payload_json,legacy_cycle_uuid,legacy_entry_id) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(input.gameId, state.identity.harness_id, eventId, input.commandId, "legacy", entry.occurred_at, JSON.stringify({ eventId, kind: "legacy", outcome: entry.entry_kind, evidence: { ...JSON.parse(entry.payload_json), legacy_entry_id: entry.entry_id, legacy_cycle_uuid: entry.cycle_uuid, caused_by_event_id: entry.caused_by_event_id } }), entry.cycle_uuid, entry.id);
        cursor = Number(result.lastInsertRowid);
        if (entry.cycle_uuid === owner.cycle_uuid && entry.entry_kind === "save_point") savePointId = entry.entry_id;
      }
      return { cursor, savePointId };
    });
    const blockers = yield* fromSync(() => JSON.parse(String(owner.blockers_json ?? "[]")));
    // Readiness is deliberately pending: importing history is not proof of a valid current build or sandbox.
    const imported = yield* transitionHarnessStateEffect(db, {
      gameId: input.gameId, commandId: `${input.commandId}:ownership`, expectedRevision: 0, now,
      patch: {
        source: { head: input.reconciledHead ?? owner.head_revision as string | null, upstream_revision: (upstreamAnchor?.upstream_revision ?? owner.base_sha) as string | null },
        execution: { desired: "paused", workflow: "none", status: "paused", blockers },
        history: { run_id: owner.active_run_id as string | null, epoch_id: latestEpoch?.id ?? null, sync_id: upstreamAnchor?.sync_id as string | undefined ?? null, save_point_id: savePointId },
      },
    });
    imported.history.timeline_cursor = cursor;
    yield* fromSync(() => {
      db.query("UPDATE harness_state SET state_json = ? WHERE game_id = ?").run(JSON.stringify(imported), input.gameId);
      db.query("INSERT INTO harness_legacy_imports VALUES (?, ?, ?, ?)").run(input.gameId, input.commandId, now, JSON.stringify({ input, cycles, timeline, lease, upstreamAnchors }));
    });
    return imported;
  }));

/** Explicit ownership cutover. All legacy rows remain a recovery checkpoint. Never called by a read or schema migration. */
export function importLegacyHarness(db: Database, input: InitializeHarnessStateInput & { reconciledHead?: string | undefined }): HarnessState {
  return runSync(importLegacyHarnessEffect(db, input));
}
