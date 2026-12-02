import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";

import { buildAttemptRecord, type AttemptCheckpointRow, type AttemptWorkerStateRow } from "@server/core/knowledge/attempt-view.js";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { addPiSession, type StateStore } from "@server/core/harness-runtime/run-state";
import { runMeleeKernelPiAgent as runPiAgent } from "@server/infrastructure/agent-runtime/kernel-pi-runner";
import { Data, Effect, Schema } from "effect"
import { runSync } from "@server/core/shared/run"

export interface AttemptRecordWorkerStateRow extends AttemptWorkerStateRow {
  run_id: string;
  epoch_id: string;
  epoch_target_id: string;
  worker_id: string;
  lifecycle_status: string;
  best_checkpoint_id: string | null;
  worker_session_ids_json: string;
  summary_json: string;
  target_claim_id: string | null;
  timeout_summary: string | null;
  error_summary: string | null;
}

export interface AttemptRecordCheckpointRow extends AttemptCheckpointRow {
  kind: "checkpoint";
  hard_gates_passed: number | boolean;
  selectable: number | boolean;
  selected: number | boolean;
  validation_status: string;
  validation_state?: string | null;
  failure_reasons_json: string;
  metadata_json: string;
}

const PiSessionTranscriptRow = Schema.Struct({
  session_id: Schema.mutableKey(Schema.String),
  session_file: Schema.mutableKey(Schema.NullOr(Schema.String)),
  role: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(Schema.String)
})
type PiSessionTranscriptRow = typeof PiSessionTranscriptRow.Type

export const AttemptRecordTranscript = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("transcript_span")),
  session_id: Schema.mutableKey(Schema.String),
  path: Schema.mutableKey(Schema.NullOr(Schema.String)),
  exists: Schema.mutableKey(Schema.Boolean)
})
export type AttemptRecordTranscript = typeof AttemptRecordTranscript.Type

export interface AttemptRecordWorkerCondenseInput {
  worker_state: Record<string, unknown> & AttemptWorkerStateRow;
  checkpoints: AttemptRecordCheckpointRow[];
  attempt: ReturnType<typeof buildAttemptRecord>;
  transcripts: AttemptRecordTranscript[];
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() ? value : undefined;
}

function parseSessionIds(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.map((item) => nonEmptyString(item)).filter((item): item is string => Boolean(item))
      : [];
  } catch {
    return [];
  }
}

export function recordAttemptSession(
  store: StateStore,
  globals: GlobalArgs,
  runId: string,
  result: Awaited<ReturnType<typeof runPiAgent>>,
): void {
  if (!runId) return;
  addPiSession({
    store,
    runId,
    role: "librarian",
    sessionId: result.sessionId,
    ...(result.sessionFile === undefined ? {} : { sessionFile: result.sessionFile }),
    provider: globals.provider,
    model: globals.model,
    thinkingLevel: globals.thinkingLevel,
    status: result.failed ? "failed" : result.dryRun ? "dry_run" : "succeeded",
    outputPath: result.outputPath,
  });
}

/** No worker_state row has the requested id. */
export class WorkerStateNotFound extends Data.TaggedError("WorkerStateNotFound")<{ readonly message: string }> {}

/** The worker state, its checkpoints, its attempt record and its transcript spans, for condensing. */
const loadWorkerCondenseInputEffect = (
  db: Database,
  workerStateId: string,
): Effect.Effect<AttemptRecordWorkerCondenseInput, WorkerStateNotFound> => Effect.suspend(() => {
  const [workerRow] = db
    .query(
      `
        SELECT
          id, run_id, epoch_id, epoch_target_id, worker_id, target_key, target_claim_id,
          lifecycle_status, started_at, ended_at, baseline_score,
          best_checkpoint_id, best_score, exact, worker_session_ids_json,
          summary_json, timeout_summary, error_summary
        FROM worker_state
        WHERE id = ?
      `,
    )
    .all(workerStateId) as AttemptRecordWorkerStateRow[];
  if (!workerRow) return Effect.fail(new WorkerStateNotFound({ message: `Worker state not found: ${workerStateId}` }));
  return Effect.sync(() => condenseInputForWorker(db, workerStateId, workerRow));
});

export function loadWorkerCondenseInput(db: Database, workerStateId: string): AttemptRecordWorkerCondenseInput {
  return runSync(loadWorkerCondenseInputEffect(db, workerStateId));
}

function condenseInputForWorker(db: Database, workerStateId: string, workerRow: AttemptRecordWorkerStateRow): AttemptRecordWorkerCondenseInput {

  const rawCheckpointRows = db
    .query(
      `
        SELECT
          id, worker_state_id, attempt_index, validation_time, old_score,
          new_score, delta, exact_match, hard_gates_passed,
          improved_over_baseline, selectable, selected, validation_status, validation_state,
          failure_reasons_json, metadata_json
        FROM worker_checkpoints
        WHERE worker_state_id = ?
        ORDER BY attempt_index ASC, validation_time ASC
      `,
    )
    .all(workerStateId) as Omit<AttemptRecordCheckpointRow, "kind">[];
  const checkpointRows: AttemptRecordCheckpointRow[] = rawCheckpointRows.map((row) => ({
    kind: "checkpoint",
    ...row,
  }));

  const transcripts: AttemptRecordTranscript[] = parseSessionIds(workerRow.worker_session_ids_json).map((sessionId) => {
    const [sessionRow] = db
      .query("SELECT session_id, session_file, role, status FROM pi_sessions WHERE session_id = ?")
      .all(sessionId) as PiSessionTranscriptRow[];
    const path = sessionRow?.session_file ?? null;
    return {
      kind: "transcript_span",
      session_id: sessionRow?.session_id ?? sessionId,
      path,
      exists: path !== null && existsSync(path),
    };
  });

  const workerState = { ...workerRow } as Record<string, unknown> & AttemptWorkerStateRow;
  delete workerState.worker_session_ids_json;
  delete workerState.summary_json;
  return {
    worker_state: workerState,
    checkpoints: checkpointRows,
    attempt: buildAttemptRecord(workerRow, checkpointRows),
    transcripts,
  };
}
