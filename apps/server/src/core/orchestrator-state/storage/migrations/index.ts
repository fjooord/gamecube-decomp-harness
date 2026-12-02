import { Database } from "bun:sqlite";
import { immediateTransactionEffect } from "../transaction.js";
import { baselineMigration } from "./001-baseline.js";
import { dropLegacyEpochColumnsMigration } from "./002-drop-legacy-epoch-columns.js";
import { addEpochBoundaryRetryMigration } from "./003-add-epoch-boundary-retry.js";
import { addTargetInfraFailureCountMigration } from "./004-add-target-infra-failure-count.js";
import { dropLegacySyncKnowledgeTablesMigration } from "./005-drop-legacy-sync-knowledge-tables.js";
import { harnessStateMigration } from "./006-harness-state.js";
import { retireCycleOwnershipMigration } from "./007-retire-cycle-ownership.js";
import { harnessKernelTracesMigration } from "./008-harness-kernel-traces.js";
import { canonicalSyncStagingMigration } from "./009-canonical-sync-staging.js";
import { harnessStateNamesMigration } from "./010-harness-state-names.js";
import { acceptedAdvisoryMigration } from "./011-accepted-advisory.js";
import { stackOnlyFunctionsMigration } from "./012-stack-only-functions.js";
import { steeringMigration } from "./013-steering.js";
import { steeringRollbacksMigration } from "./014-steering-rollbacks.js";
import { unverifiedMatchesMigration } from "./015-unverified-matches.js";
import { certificationMigration } from "./016-certification.js";
import { evidenceReviewMigration } from "./017-evidence-review.js";
import { compilerDeltaMigration } from "./018-compiler-delta.js";
import { SCHEMA_MIGRATIONS_DDL } from "./ddl.js";
import { type StorageMigration, StorageMigrationError } from "./types.js";
import { Console, Effect, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";

export { StorageMigrationError, type StorageMigration } from "./types.js";

export const storageMigrations: readonly StorageMigration[] = Object.freeze([
  baselineMigration,
  dropLegacyEpochColumnsMigration,
  addEpochBoundaryRetryMigration,
  addTargetInfraFailureCountMigration,
  dropLegacySyncKnowledgeTablesMigration,
  harnessStateMigration,
  retireCycleOwnershipMigration,
  harnessKernelTracesMigration,
  canonicalSyncStagingMigration,
  harnessStateNamesMigration,
  acceptedAdvisoryMigration,
  stackOnlyFunctionsMigration,
  steeringMigration,
  steeringRollbacksMigration,
  unverifiedMatchesMigration,
  certificationMigration,
  evidenceReviewMigration,
  compilerDeltaMigration,
]);

const AppliedMigrationRow = Schema.Struct({
  version: Schema.mutableKey(Schema.Number),
  name: Schema.mutableKey(Schema.String)
})
type AppliedMigrationRow = typeof AppliedMigrationRow.Type

export const MigrationBookkeepingStatus = Schema.Literals(["behind", "exact", "ahead", "divergent"])
export type MigrationBookkeepingStatus = typeof MigrationBookkeepingStatus.Type

export function classifyMigrationBookkeeping(
  applied: readonly AppliedMigrationRow[],
  known: readonly Pick<StorageMigration, "version" | "name">[],
): MigrationBookkeepingStatus {
  const sharedLength = Math.min(applied.length, known.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (
      applied[index]?.version !== known[index]?.version ||
      applied[index]?.name !== known[index]?.name
    ) {
      return "divergent";
    }
  }
  if (applied.length < known.length) return "behind";
  if (applied.length > known.length) return "ahead";
  return "exact";
}

const SchemaObjectRow = Schema.Struct({
  type: Schema.mutableKey(Schema.String),
  name: Schema.mutableKey(Schema.String),
  tbl_name: Schema.mutableKey(Schema.String),
  sql: Schema.mutableKey(Schema.String)
})
type SchemaObjectRow = typeof SchemaObjectRow.Type

function tableExists(db: Database, table: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
}

function ensureBookkeepingTable(db: Database): void {
  if (!tableExists(db, "schema_migrations")) db.exec(SCHEMA_MIGRATIONS_DDL);
}

function columnExists(db: Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  const quoted = `"${table.replaceAll('"', '""')}"`;
  return (db.query(`PRAGMA table_info(${quoted})`).all() as Array<{ name: string }>).some(
    (row) => row.name === column,
  );
}

function hasBaselineSentinels(db: Database): boolean {
  return (
    tableExists(db, "game_events") &&
    (tableExists(db, "dispatch_state") || columnExists(db, "harness_state", "active_workflow_json")) &&
    (tableExists(db, "cycles") || tableExists(db, "historical_cycles")) &&
    tableExists(db, "game_upstream_anchors") &&
    columnExists(db, "dispatch_handoff_snapshots", "terminal_game_revision")
  );
}

function schemaObjects(db: Database): SchemaObjectRow[] {
  return db
    .query(`
      SELECT type, name, tbl_name, sql
      FROM sqlite_schema
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      ORDER BY
        CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 WHEN 'view' THEN 3 ELSE 4 END,
        name
    `)
    .all() as SchemaObjectRow[];
}

function schemaMatchesBaseline(db: Database): boolean {
  const expected = new Database(":memory:");
  try {
    expected.exec(SCHEMA_MIGRATIONS_DDL);
    baselineMigration.up(expected);
    return JSON.stringify(schemaObjects(db)) === JSON.stringify(schemaObjects(expected));
  } finally {
    expected.close();
  }
}

function applicationObjectCount(db: Database): number {
  const row = db
    .query(`
      SELECT count(*) AS count
      FROM sqlite_schema
      WHERE sql IS NOT NULL
        AND name NOT LIKE 'sqlite_%'
        AND name != 'schema_migrations'
    `)
    .get() as { count: number };
  return Number(row.count);
}

function readAppliedMigrations(db: Database): AppliedMigrationRow[] {
  return db
    .query("SELECT version, name FROM schema_migrations ORDER BY version")
    .all() as AppliedMigrationRow[];
}

function aheadWarning(applied: AppliedMigrationRow[]): string {
  return `schema is ahead of this process: applied through v${applied.at(-1)?.version}, this build knows v${storageMigrations.at(-1)?.version}`;
}

const fail = (message: string) => new StorageMigrationError({ message });

export const verifyStorageSchemaEffect = (db: Database): Effect.Effect<void, StorageMigrationError | Rejected> =>
  Effect.gen(function* () {
    const knownVersion = storageMigrations.at(-1)?.version ?? 0;
    if (!(yield* fromSync(() => tableExists(db, "schema_migrations")))) {
      return yield* fail(
        `schema is behind this process: no migration bookkeeping exists, this build requires v${knownVersion}`,
      );
    }

    const applied = yield* fromSync(() => readAppliedMigrations(db));
    const status = classifyMigrationBookkeeping(applied, storageMigrations);
    if (status === "behind") {
      return yield* fail(
        `schema is behind this process: applied through v${applied.at(-1)?.version ?? 0}, this build requires v${knownVersion}`,
      );
    }

    if (status === "divergent") {
      return yield* fail(`Storage migration bookkeeping diverges from this build: ${JSON.stringify(applied)}.`);
    }
    if (!(yield* fromSync(() => hasBaselineSentinels(db)))) {
      return yield* fail("Storage schema is missing required baseline sentinels.");
    }
    if (status === "ahead") yield* Console.warn(aheadWarning(applied));
  });

export function verifyStorageSchema(db: Database): void {
  runSync(verifyStorageSchemaEffect(db));
}

function resetBaselineBookkeeping(db: Database): void {
  db.exec("DELETE FROM schema_migrations");
  db.query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
    baselineMigration.version,
    baselineMigration.name,
    new Date().toISOString(),
  );
}

const applyPendingMigrations = (db: Database): Effect.Effect<void, StorageMigrationError | Rejected> =>
  Effect.gen(function* () {
    const appliedVersions = yield* fromSync(() => new Set(
      (db.query("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(
        ({ version }) => version,
      ),
    ));
    for (const migration of storageMigrations) {
      if (appliedVersions.has(migration.version)) continue;
      yield* migration.upEffect(db);
      yield* fromSync(() => db.query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      ));
    }
  });

const migrateInTransaction = (db: Database): Effect.Effect<void, StorageMigrationError | Rejected> =>
  Effect.gen(function* () {
    yield* fromSync(() => ensureBookkeepingTable(db));

    const applied = yield* fromSync(() => readAppliedMigrations(db));
    if (applied.length > 0) {
      const bookkeepingStatus = classifyMigrationBookkeeping(applied, storageMigrations);
      const hasSentinels = yield* fromSync(() => hasBaselineSentinels(db));
      if (bookkeepingStatus === "ahead") {
        if (!hasSentinels) {
          return yield* fail(
            `Storage schema is not the squashed baseline (bookkeeping: ${JSON.stringify(applied)}). Missing baseline sentinels.`,
          );
        }
        yield* Console.warn(aheadWarning(applied));
        return;
      }
      if ((bookkeepingStatus === "behind" || bookkeepingStatus === "exact") && hasSentinels) {
        return yield* applyPendingMigrations(db);
      }
      if (bookkeepingStatus === "divergent" || !hasSentinels) {
        return yield* fail(
          `Storage schema is not the squashed baseline (bookkeeping: ${JSON.stringify(applied)}). ` +
            "Migration bookkeeping diverges from this build or baseline sentinels are missing.",
        );
      }
    }

    if ((yield* fromSync(() => applicationObjectCount(db))) === 0) {
      yield* baselineMigration.upEffect(db);
      yield* fromSync(() => resetBaselineBookkeeping(db));
      return yield* applyPendingMigrations(db);
    }

    if (!(yield* fromSync(() => schemaMatchesBaseline(db)))) {
      return yield* fail(
        `Storage schema is not the squashed baseline (bookkeeping: ${JSON.stringify(applied)}). ` +
          "No compat migration path exists: recreate the state directory, or align the schema with the squashed baseline manually. Live orchestrator databases are product state - recreating one is an operator decision.",
      );
    }

    if (
      applied.length !== 1 ||
      applied[0]?.version !== baselineMigration.version ||
      applied[0]?.name !== baselineMigration.name
    ) {
      yield* fromSync(() => resetBaselineBookkeeping(db));
    }
    yield* applyPendingMigrations(db);
  });

export const runStorageMigrationsEffect = (db: Database): Effect.Effect<void, StorageMigrationError | Rejected> =>
  immediateTransactionEffect(db, migrateInTransaction(db));

export function runStorageMigrations(db: Database): void {
  runSync(runStorageMigrationsEffect(db));
}
