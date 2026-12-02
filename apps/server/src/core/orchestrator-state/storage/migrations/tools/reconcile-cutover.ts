import type { Database } from "bun:sqlite";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { newSpanId, type JsonObject } from "@server/core/harness-state/events.js";
import { Data, Effect, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { appendGameEventEffect, type GameEventEnvelopeError } from "@server/core/harness-state/events.js";
import type { GameEventContractError } from "@server/core/harness-state/event-registry.js";

export const CutoverReconciliation = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  cycleUuid: Schema.mutableKey(Schema.String),
  originalWorktree: Schema.mutableKey(Schema.String),
  worktree: Schema.mutableKey(Schema.String),
  repository: Schema.mutableKey(Schema.String),
  storedHead: Schema.mutableKey(Schema.String),
  observedHead: Schema.mutableKey(Schema.String),
  syncId: Schema.mutableKey(Schema.String),
  leaseId: Schema.mutableKey(Schema.String),
  reason: Schema.mutableKey(Schema.String)
})
export type CutoverReconciliation = typeof CutoverReconciliation.Type
/** The reconciliation plan or the checkout does not match the stored ownership. */
export class ReconciliationError extends Data.TaggedError("ReconciliationError")<{ readonly message: string }> {}

const fail = (message: string) => new ReconciliationError({ message });

const RECONCILIATION_KEYS = ["gameId", "cycleUuid", "originalWorktree", "worktree", "repository", "storedHead", "observedHead", "syncId", "leaseId", "reason"] as const;

export const readReconciliationEffect = (file?: string): Effect.Effect<CutoverReconciliation | undefined, ReconciliationError | Rejected> =>
  Effect.gen(function* () {
    if (!file) return undefined;
    const value = yield* fromSync(() => JSON.parse(readFileSync(file, "utf8")));
    for (const key of RECONCILIATION_KEYS) {
      if (typeof value[key] !== "string" || !value[key].trim()) return yield* fail(`Reconciliation requires ${key}`);
    }
    return value;
  });

export function readReconciliation(file?: string): CutoverReconciliation | undefined {
  return runSync(readReconciliationEffect(file));
}

const git = (cwd: string, args: string[]): Effect.Effect<string, ReconciliationError | Rejected> =>
  Effect.gen(function* () {
    const result = yield* fromSync(() => Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" }));
    if (result.exitCode) return yield* fail(`Reconciliation Git check failed: ${result.stderr.toString().trim()}`);
    return result.stdout.toString().trim();
  });

export interface ReconciliationOriginals {
  readonly sync: Record<string, unknown>;
  readonly lease: Record<string, unknown>;
  readonly active: Record<string, unknown> | null;
}

export const verifyReconciliationEffect = (
  db: Database,
  plan: CutoverReconciliation,
  owner: Record<string, unknown>,
  expectedPath: string,
  worktree: string,
  gameId: string,
): Effect.Effect<ReconciliationOriginals, ReconciliationError | Rejected> =>
  Effect.gen(function* () {
    const matches = plan.gameId === gameId && plan.cycleUuid === owner.cycle_uuid && plan.storedHead === owner.head_revision && resolve(plan.originalWorktree) === resolve(expectedPath) &&
      (yield* fromSync(() => realpathSync(plan.worktree) === realpathSync(worktree)));
    if (!matches) return yield* fail("Reconciliation does not match stored ownership and requested checkout");
    const top = yield* git(worktree, ["rev-parse", "--show-toplevel"]);
    if ((yield* fromSync(() => realpathSync(top) !== realpathSync(worktree)))) return yield* fail("Reconciled checkout must be a Git root");
    const common = (cwd: string) => git(cwd, ["rev-parse", "--git-common-dir"]).pipe(
      Effect.flatMap((dir) => fromSync(() => realpathSync(resolve(cwd, dir)))),
    );
    if ((yield* common(worktree)) !== (yield* common(plan.repository))) return yield* fail("Reconciled checkout and repository have different Git ownership");
    if (yield* git(worktree, ["status", "--porcelain", "--untracked-files=all"])) return yield* fail("Reconciled checkout must be clean");
    if ((yield* git(worktree, ["rev-parse", "HEAD"])) !== plan.observedHead) return yield* fail("Reconciled checkout HEAD changed");
    yield* git(worktree, ["merge-base", "--is-ancestor", plan.storedHead, plan.observedHead]);
    const sync = yield* fromSync(() => db.query("SELECT * FROM sync_state WHERE sync_id = ? AND game_id = ?").get(plan.syncId, gameId) as Record<string, unknown> | null);
    const lease = yield* fromSync(() => db.query("SELECT * FROM dispatch_state WHERE game_id = ?").get(gameId) as Record<string, unknown> | null);
    const active: Record<string, unknown> | null = lease?.active_workflow_json ? yield* fromSync(() => JSON.parse(String(lease.active_workflow_json))) : null;
    if (!sync || !lease || sync.status !== "blocked" || sync.staging_json != null || sync.publication_json != null || active?.lease_id !== plan.leaseId || active?.workflow_id !== plan.syncId || active?.kind !== "sync") return yield* fail("Reconciliation requires the exact blocked, unstaged, unpublished Sync and its lease");
    if ((yield* fromSync(() => JSON.parse(String(lease.queued_requests_json ?? "[]")))).length) return yield* fail("Reconcile queued dispatch requests before cutover");
    if (yield* fromSync(() => db.query("SELECT 1 FROM sync_push_records WHERE sync_id = ? LIMIT 1").get(plan.syncId))) return yield* fail("Reconciliation cannot cancel a Sync with push records");
    return { sync, lease, active };
  });

export function verifyReconciliation(db: Database, plan: CutoverReconciliation, owner: Record<string, unknown>, expectedPath: string, worktree: string, gameId: string): ReconciliationOriginals {
  return runSync(verifyReconciliationEffect(db, plan, owner, expectedPath, worktree, gameId));
}

/** Runs inside the cutover transaction, after the untouched SQLite backup exists. */
export const applyReconciliationEffect = (
  db: Database,
  plan: CutoverReconciliation,
  commandId: string,
  originals: ReconciliationOriginals,
): Effect.Effect<{ cancelledEventId: string; releasedEventId: string }, GameEventEnvelopeError | GameEventContractError | Rejected> =>
  Effect.gen(function* () {
    const now = new Date().toISOString();
    const context = { gameId: plan.gameId, correlationId: commandId, causationId: String(originals.sync.caused_by_event_id), traceId: String(originals.sync.trace_id), spanId: newSpanId(), parentSpanId: null, actor: "operator" as const, occurredAt: now };
    yield* fromSync(() => {
      db.exec("CREATE TABLE IF NOT EXISTS historical_cutover_reconciliations(command_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, evidence_json TEXT NOT NULL)");
      db.query("INSERT INTO historical_cutover_reconciliations VALUES(?,?,?)").run(commandId, now, JSON.stringify({ plan, originals }));
    });
    const cancelled = yield* appendGameEventEffect(db, { ...context, eventType: "sync.cancelled", subjectKind: "sync_workflow", subjectId: plan.syncId, payload: { from_status: "blocked", to_status: "cancelled", discarded_staging_workspace_id: null, untouched_harness_head: plan.observedHead, untouched_submodule_heads: [] } });
    yield* fromSync(() => db.query("UPDATE sync_state SET status='cancelled',revision=revision+1,updated_at=?,latest_event_sequence=?,caused_by_event_id=? WHERE sync_id=?").run(now, cancelled.sequence, cancelled.eventId, plan.syncId));
    const released = yield* appendGameEventEffect(db, { ...context, spanId: newSpanId(), causationId: cancelled.eventId, eventType: "game.dispatch_released", subjectKind: "game", subjectId: plan.gameId, payload: { old_lease_holder: originals.active as JsonObject, handoff_snapshot_id: null, handoff_snapshot_content_hash: null, terminal_revision: Number(originals.lease.revision) + 1, recovery: true, recovery_reason: `One-time harness cutover: ${plan.reason}`, cancelled_subject_ids: [plan.syncId] } });
    yield* fromSync(() => db.query("UPDATE dispatch_state SET active_workflow_json=NULL,revision=revision+1,updated_at=?,caused_by_event_id=? WHERE game_id=?").run(now, released.eventId, plan.gameId));
    return { cancelledEventId: cancelled.eventId, releasedEventId: released.eventId };
  });

/** Runs inside the cutover transaction, after the untouched SQLite backup exists. */
export function applyReconciliation(db: Database, plan: CutoverReconciliation, commandId: string, originals: ReconciliationOriginals) {
  return runSync(applyReconciliationEffect(db, plan, commandId, originals));
}
