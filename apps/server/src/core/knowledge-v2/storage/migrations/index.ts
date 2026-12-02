import type { Database } from "bun:sqlite";
import { immediateTransactionEffect } from "../transaction.js";
import { baselineMigration } from "./001-baseline.js";
import { runNarrativeMigration } from "./002-run-narrative.js";
import { evidenceFactIdIndexMigration } from "./003-evidence-fact-id-index.js";
import { workerRunIntegrationDetailMigration } from "./004-worker-run-integration-detail.js";
import { targetMovedToIdMigration } from "./005-target-moved-to-id.js";
import { eventNoteCauseMigration } from "./006-event-note-cause.js";
import { checkpointConfirmedPathwayMigration } from "./007-checkpoint-confirmed-pathway.js";
import { SCHEMA_MIGRATIONS_DDL } from "./ddl.js";
import type { KnowledgeStorageMigration } from "./types.js";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

/** The stored migration rows do not match the migrations of this build. */
export class KnowledgeMigrationError extends Data.TaggedError("KnowledgeMigrationError")<{ readonly message: string }> {}

export type { KnowledgeStorageMigration } from "./types.js";

export const knowledgeStorageMigrations: readonly KnowledgeStorageMigration[] = Object.freeze([
  baselineMigration,
  runNarrativeMigration,
  evidenceFactIdIndexMigration,
  workerRunIntegrationDetailMigration,
  targetMovedToIdMigration,
  eventNoteCauseMigration,
  checkpointConfirmedPathwayMigration,
]);

const AppliedMigrationRow = Schema.Struct({
  version: Schema.mutableKey(Schema.Number),
  name: Schema.mutableKey(Schema.String)
})
type AppliedMigrationRow = typeof AppliedMigrationRow.Type

function readAppliedMigrations(db: Database): AppliedMigrationRow[] {
  return db
    .query("SELECT version, name FROM schema_migrations ORDER BY version")
    .all() as AppliedMigrationRow[];
}

const validateAppliedMigrations = (applied: readonly AppliedMigrationRow[]): Effect.Effect<void, KnowledgeMigrationError> =>
  Effect.suspend(() => {
    for (let index = 0; index < applied.length; index += 1) {
      const row = applied[index];
      const expected = knowledgeStorageMigrations[index];
      if (!row || !expected || row.version !== expected.version || row.name !== expected.name) {
        return Effect.fail(new KnowledgeMigrationError({
          message: `Knowledge storage migration bookkeeping diverges from this build: ${JSON.stringify(applied)}.`,
        }));
      }
    }
    return Effect.void;
  });

/** One BEGIN IMMEDIATE transaction: the bookkeeping table, the check, then each missing migration in order. */
export const runKnowledgeStorageMigrationsEffect = (db: Database): Effect.Effect<void, KnowledgeMigrationError | Rejected> =>
  immediateTransactionEffect(db, Effect.gen(function* () {
    yield* fromSync(() => db.exec(SCHEMA_MIGRATIONS_DDL));
    const applied = yield* fromSync(() => readAppliedMigrations(db));
    yield* validateAppliedMigrations(applied);
    yield* fromSync(() => {
      const appliedVersions = new Set(applied.map(({ version }) => version));
      const insertMigration = db.query(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      );
      for (const migration of knowledgeStorageMigrations) {
        if (appliedVersions.has(migration.version)) continue;
        migration.up(db);
        insertMigration.run(migration.version, migration.name, new Date().toISOString());
      }
    });
  }));

export function runKnowledgeStorageMigrations(db: Database): void {
  runSync(runKnowledgeStorageMigrationsEffect(db));
}
