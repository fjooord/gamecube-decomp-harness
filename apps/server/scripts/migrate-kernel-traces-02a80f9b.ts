#!/usr/bin/env bun

import { Database, type SQLQueryBindings } from "bun:sqlite";
import { getContainer } from "@codecaine-ai/agent-kernel-db";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

import {
  ensureKernelObservabilitySchema,
  openMeleeKernelDatabase,
} from "../src/infrastructure/kernel/bridge/database.js";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "../src/core/shared/run.js";
import { Config, Console, Data, Effect, Exit, Fiber, Option, Schema, Stream } from "effect";

/** The migration refused or failed a check: an export, a reference, a count or a row differs. */
class MigrationError extends Data.TaggedError("MigrationError")<{ readonly message: string }> {}

const migrationError = (message: string) => new MigrationError({ message });

/** `try { body } finally { finalizer }`, where a failed finalizer fails the whole, as a throwing finally block did. */
const tryFinally = <A, E, E2>(body: Effect.Effect<A, E>, finalizer: Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  Effect.exit(body).pipe(
    Effect.flatMap((exit) => finalizer.pipe(Effect.andThen(Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))),
  );

const SESSION_SHORT_ID = "02a80f9b";
const SESSION_ID = "02a80f9b-1045-481b-88cf-d32b7a673afe";
const BATCH_SIZE = 2_000;
const PROGRESS_EVERY = 100_000;
const SOURCE_CONTAINER = "agent-kernel-db";
const SOURCE_DATABASE = "agent_kernel";
const SOURCE_USER = "agent_kernel";
const VERIFIED_SOURCE_COUNTS = {
  containers: 14_339,
  pi_agent_sessions: 14_604,
  agent_runs: 14_233,
  trace_events: 2_390_055,
  prompt_revisions: 7,
  kernel_registrations: 1,
} as const;

const REPO_ROOT = resolve(import.meta.dir, "../../..");

/** Where the migration reads and writes, from the environment. */
interface MigrationSettings {
  skipExport: boolean;
  sqlitePath: string;
  stageDir: string;
}

const migrationSettings = Effect.gen(function* () {
  const skipExport = yield* Config.option(Config.String("MIGRATE_KERNEL_TRACES_SKIP_EXPORT"));
  const sqlitePath = yield* Config.option(Config.String("KERNEL_MIGRATION_DB_PATH"));
  const stageDir = yield* Config.option(Config.String("KERNEL_MIGRATION_STAGE_DIR"));
  const settings: MigrationSettings = {
    skipExport: Option.getOrUndefined(skipExport) === "1",
    sqlitePath: resolve(Option.getOrElse(sqlitePath, () => resolve(REPO_ROOT, "games/melee/state/agent-kernel.sqlite"))),
    stageDir: resolve(Option.getOrElse(stageDir, () => `/private/tmp/kernel-migrate-${SESSION_SHORT_ID}`)),
  };
  return settings;
});

const JsonRow = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonRow = typeof JsonRow.Type

// TableSpec stays a TypeScript type: it uses the generic type `ReadonlySet<string>`.
interface TableSpec {
  columns: readonly string[];
  jsonColumns: ReadonlySet<string>;
  primaryKey: string;
}

const TABLES = {
  containers: {
    columns: [
      "id",
      "kernel_id",
      "kind",
      "app_key",
      "label",
      "status",
      "parent_container_id",
      "phase",
      "phase_vocabulary",
      "working_dir",
      "metadata",
      "usage_input_tokens",
      "usage_output_tokens",
      "usage_cache_read",
      "usage_cache_write",
      "usage_cost_estimate",
      "created_at",
      "started_at",
      "ended_at",
    ],
    jsonColumns: new Set(["app_key", "phase_vocabulary", "metadata"]),
    primaryKey: "id",
  },
  pi_agent_sessions: {
    columns: [
      "id",
      "container_id",
      "parent_session_id",
      "parent_tool_use_id",
      "agent_name",
      "display_label",
      "model",
      "prompt_hash",
      "status",
      "phase",
      "usage_input_tokens",
      "usage_output_tokens",
      "created_at",
      "ended_at",
    ],
    jsonColumns: new Set<string>(),
    primaryKey: "id",
  },
  agent_runs: {
    columns: [
      "id",
      "pi_session_id",
      "container_id",
      "parent_run_id",
      "parent_tool_use_id",
      "agent_name",
      "trigger",
      "inbound_event_id",
      "outbound_event_id",
      "display_label",
      "phase",
      "status",
      "usage_input_tokens",
      "usage_output_tokens",
      "usage_cache_read",
      "usage_cache_write",
      "usage_cost_estimate",
      "started_at",
      "ended_at",
    ],
    jsonColumns: new Set<string>(),
    primaryKey: "id",
  },
  trace_events: {
    columns: [
      "event_id",
      "container_id",
      "run_id",
      "pi_session_id",
      "agent_id",
      "user_id",
      "type",
      "source",
      "trace_level",
      "event_data",
      "span_id",
      "parent_event_id",
      "timestamp",
    ],
    jsonColumns: new Set(["event_data"]),
    primaryKey: "event_id",
  },
  prompt_revisions: {
    columns: [
      "hash",
      "agent_name",
      "schema_version",
      "document",
      "rendered_text",
      "source",
      "created_at",
    ],
    jsonColumns: new Set<string>(),
    primaryKey: "hash",
  },
  kernel_registrations: {
    columns: [
      "kernel_id",
      "display_name",
      "working_dir",
      "pi_sessions_dir",
      "app_base_url",
      "app_trace_url_template",
      "generic_trace_url_template",
      "marker_config",
      "metadata",
      "registered_at",
      "last_seen_at",
      "created_at",
      "updated_at",
    ],
    jsonColumns: new Set(["marker_config", "metadata"]),
    primaryKey: "kernel_id",
  },
} as const satisfies Record<string, TableSpec>;

type TableName = keyof typeof TABLES;

const CONTAINER_SCOPE = `metadata::text LIKE '%${SESSION_SHORT_ID}%'`;
const SCOPED_CONTAINERS_CTE = `
  scoped_containers AS (
    SELECT id, kernel_id
    FROM containers
    WHERE ${CONTAINER_SCOPE}
  )`;
const SCOPED_SESSIONS_CTE = `
  scoped_pi_agent_sessions AS (
    SELECT id
    FROM pi_agent_sessions
    WHERE container_id IN (SELECT id FROM scoped_containers)
       OR app_session_id::text = '${SESSION_ID}'
  )`;

function rowJsonQuery(innerQuery: string): string {
  return `SELECT row_to_json(export_row)::text FROM (${innerQuery}) AS export_row`;
}

function selectedColumns(table: TableName, prefix = ""): string {
  return TABLES[table].columns.map((column) => `${prefix}${column}`).join(", ");
}

const EXPORT_QUERIES: Record<TableName, string> = {
  containers: rowJsonQuery(`
    SELECT ${selectedColumns("containers")}
    FROM containers
    WHERE ${CONTAINER_SCOPE}
    ORDER BY id
  `),
  pi_agent_sessions: rowJsonQuery(`
    WITH ${SCOPED_CONTAINERS_CTE}
    SELECT ${selectedColumns("pi_agent_sessions", "session.")}
    FROM pi_agent_sessions AS session
    WHERE session.container_id IN (SELECT id FROM scoped_containers)
       OR session.app_session_id::text = '${SESSION_ID}'
    ORDER BY session.id
  `),
  agent_runs: rowJsonQuery(`
    WITH ${SCOPED_CONTAINERS_CTE}, ${SCOPED_SESSIONS_CTE}
    SELECT ${selectedColumns("agent_runs", "run.")}
    FROM agent_runs AS run
    WHERE run.container_id IN (SELECT id FROM scoped_containers)
       OR run.pi_session_id IN (SELECT id FROM scoped_pi_agent_sessions)
    ORDER BY run.id
  `),
  trace_events: rowJsonQuery(`
    WITH ${SCOPED_CONTAINERS_CTE}
    SELECT ${selectedColumns("trace_events", "event.")}
    FROM trace_events AS event
    WHERE event.container_id IN (SELECT id FROM scoped_containers)
    ORDER BY event.event_id
  `),
  prompt_revisions: rowJsonQuery(`
    SELECT ${selectedColumns("prompt_revisions")}
    FROM prompt_revisions
    ORDER BY hash
  `),
  kernel_registrations: rowJsonQuery(`
    WITH ${SCOPED_CONTAINERS_CTE}
    SELECT
      registration.kernel_id,
      registration.display_name,
      registration.working_dir,
      registration.pi_sessions_dir,
      registration.app_base_url,
      registration.app_trace_url_template,
      registration.generic_trace_url_template,
      registration.marker_config,
      registration.metadata,
      to_char(registration.registered_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS registered_at,
      to_char(registration.last_seen_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen_at,
      to_char(registration.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
      to_char(registration.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
    FROM kernel_registrations AS registration
    WHERE registration.kernel_id IN (
      SELECT DISTINCT kernel_id FROM scoped_containers
    )
    ORDER BY registration.kernel_id
  `),
};

const SOURCE_COUNTS_QUERY = `
  WITH ${SCOPED_CONTAINERS_CTE}, ${SCOPED_SESSIONS_CTE},
  scoped_agent_runs AS (
    SELECT id
    FROM agent_runs
    WHERE container_id IN (SELECT id FROM scoped_containers)
       OR pi_session_id IN (SELECT id FROM scoped_pi_agent_sessions)
  )
  SELECT json_build_object(
    'containers', (SELECT count(*) FROM scoped_containers),
    'pi_agent_sessions', (SELECT count(*) FROM scoped_pi_agent_sessions),
    'agent_runs', (SELECT count(*) FROM scoped_agent_runs),
    'trace_events', (
      SELECT count(*)
      FROM trace_events
      WHERE container_id IN (SELECT id FROM scoped_containers)
    ),
    'prompt_revisions', (SELECT count(*) FROM prompt_revisions),
    'kernel_registrations', (
      SELECT count(*)
      FROM kernel_registrations
      WHERE kernel_id IN (SELECT DISTINCT kernel_id FROM scoped_containers)
    )
  )::text
`;

const printUsage = (settings: MigrationSettings) => Effect.gen(function* () {
  yield* Console.log(`Usage: bun apps/server/scripts/migrate-kernel-traces-${SESSION_SHORT_ID}.ts\n`);
  yield* Console.log(`Source: Docker container ${SOURCE_CONTAINER}, database ${SOURCE_DATABASE}`);
  yield* Console.log(`Destination: ${settings.sqlitePath}`);
  yield* Console.log(`Stage directory: ${settings.stageDir}`);
});

function stagedRowsPath(settings: MigrationSettings, table: TableName): string {
  return resolve(settings.stageDir, `${table}.${settings.skipExport ? "ndjson" : "csv"}`);
}

function csvJsonLine(line: string): JsonRow {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  const json = clean.startsWith('"') && clean.endsWith('"')
    ? clean.slice(1, -1).replaceAll('""', '"')
    : clean;
  return JSON.parse(json) as JsonRow;
}

function countNewlines(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) {
    if (byte === 10) count += 1;
  }
  return count;
}

const exportQuery = (
  label: string,
  query: string,
  outputPath: string,
) => Effect.gen(function* () {
  // psql backslash commands end at a newline, so keep the full \copy command
  // on one physical line while still defining readable SQL above.
  const compactQuery = query.replace(/\s+/g, " ").trim();
  const command = [
    "docker",
    "exec",
    SOURCE_CONTAINER,
    "psql",
    "-U",
    SOURCE_USER,
    "-d",
    SOURCE_DATABASE,
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    "-q",
    "-c",
    `\\copy (${compactQuery}) TO STDOUT WITH (FORMAT csv)`,
  ];
  const child = yield* fromSync(() => Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
  }));
  // stderr drains while stdout streams, as before, so a full stderr pipe never stalls the export.
  const stderrFiber = yield* Effect.forkChild(fromPromise(() => new Response(child.stderr).text()));
  const output = yield* fromSync(() => createWriteStream(outputPath, { flags: "w" }));
  let rows = 0;
  let nextProgress = PROGRESS_EVERY;

  yield* tryCatch(
    Stream.fromAsyncIterable(child.stdout, (cause) => new Rejected({ cause })).pipe(
      Stream.runForEach((chunk) => Effect.gen(function* () {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        rows += countNewlines(bytes);
        if (!output.write(bytes)) yield* fromPromise(() => once(output, "drain"));
        if (rows >= nextProgress) {
          yield* Console.log(`[export] ${label}: ${rows.toLocaleString()} rows`);
          while (rows >= nextProgress) nextProgress += PROGRESS_EVERY;
        }
      })),
      Effect.andThen(Effect.sync(() => output.end())),
      Effect.andThen(fromPromise(() => once(output, "close"))),
    ),
    (error) => Effect.sync(() => output.destroy()).pipe(Effect.andThen(Effect.fail(new Rejected({ cause: error })))),
  );

  const exitCode = yield* fromPromise(() => child.exited);
  const stderr = yield* Fiber.join(stderrFiber);
  if (exitCode !== 0) {
    return yield* migrationError(
      `Postgres export failed for ${label} with exit ${exitCode}: ${stderr.trim()}`,
    );
  }
  if (stderr.trim()) yield* Console.error(stderr.trim());
  yield* Console.log(`[export] ${label}: ${rows.toLocaleString()} rows complete`);
  return rows;
});

/** The staged rows of a file, one JSON row per non-empty line, read when the stream runs. */
const readRows = (path: string): Stream.Stream<JsonRow, Rejected> =>
  Stream.suspend(() => Stream.fromAsyncIterable(
    createInterface({
      input: createReadStream(path),
      crlfDelay: Infinity,
    }),
    (cause) => new Rejected({ cause }),
  )).pipe(
    Stream.filter((line) => line.length > 0),
    Stream.mapEffect((line) => fromSync(() => csvJsonLine(line))),
  );

const readAllRows = (path: string): Effect.Effect<JsonRow[], Rejected> => Stream.runCollect(readRows(path));

function sqliteValue(spec: TableSpec, column: string, value: unknown): SQLQueryBindings {
  if (value === null || value === undefined) return null;
  if (spec.jsonColumns.has(column)) return JSON.stringify(value);
  // A staged row is parsed JSON: a scalar, or an object SQLite binds as it is.
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return value;
  if (typeof value === "object") return value as SQLQueryBindings;
  return String(value);
}

function upsertStatement(database: Database, table: TableName) {
  const spec = TABLES[table];
  const placeholders = spec.columns.map(() => "?").join(", ");
  const updates = spec.columns
    .filter((column) => column !== spec.primaryKey)
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");
  return database.query(`
    INSERT INTO ${table} (${spec.columns.join(", ")})
    VALUES (${placeholders})
    ON CONFLICT (${spec.primaryKey}) DO UPDATE SET ${updates}
  `);
}

function insertOrIgnoreStatement(database: Database, table: TableName) {
  const spec = TABLES[table];
  return database.query(`
    INSERT OR IGNORE INTO ${table} (${spec.columns.join(", ")})
    VALUES (${spec.columns.map(() => "?").join(", ")})
  `);
}

function bindRow(table: TableName, row: JsonRow): SQLQueryBindings[] {
  const spec = TABLES[table];
  return spec.columns.map((column) => sqliteValue(spec, column, row[column]));
}

const parentFirst = (
  rows: JsonRow[],
  keyColumn: string,
  parentColumn: string,
): Effect.Effect<JsonRow[], MigrationError> => Effect.gen(function* () {
  const pending = new Map(
    rows.map((row) => [String(row[keyColumn]), row] as const),
  );
  const ordered: JsonRow[] = [];
  while (pending.size > 0) {
    let moved = 0;
    for (const [key, row] of pending) {
      const parent = row[parentColumn];
      if (parent === null || parent === undefined || !pending.has(String(parent))) {
        ordered.push(row);
        pending.delete(key);
        moved += 1;
      }
    }
    if (moved === 0) {
      return yield* migrationError(
        `Parent cycle found through ${parentColumn}: ${[...pending.keys()].slice(0, 5).join(", ")}`,
      );
    }
  }
  return ordered;
});

function existingIds(database: Database, table: string, keyColumn: string): Set<string> {
  const rows = database.query(`SELECT ${keyColumn} AS id FROM ${table}`).all() as Array<{
    id: string;
  }>;
  return new Set(rows.map((row) => String(row.id)));
}

const assertReferences = (
  label: string,
  rows: JsonRow[],
  column: string,
  allowedIds: Set<string>,
): Effect.Effect<void, MigrationError> => Effect.gen(function* () {
  const missing = new Set<string>();
  for (const row of rows) {
    const value = row[column];
    if (value !== null && value !== undefined && !allowedIds.has(String(value))) {
      missing.add(String(value));
    }
  }
  if (missing.size > 0) {
    return yield* migrationError(
      `${label} has ${missing.size} references outside the migration scope in ${column}: ${[...missing].slice(0, 5).join(", ")}`,
    );
  }
});

const migrateRows = (
  database: Database,
  table: Exclude<TableName, "trace_events">,
  rows: JsonRow[],
) => Effect.gen(function* () {
  const statement = yield* fromSync(() => upsertStatement(database, table));
  // One SQLite transaction per batch, as before: each batch commits whole or not at all.
  const writeBatch = database.transaction((batch: JsonRow[]) => {
    for (const row of batch) statement.run(...bindRow(table, row));
  });
  let completed = 0;
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const batch = rows.slice(offset, offset + BATCH_SIZE);
    yield* fromSync(() => writeBatch(batch));
    completed += batch.length;
    if (completed % PROGRESS_EVERY === 0 || completed === rows.length) {
      yield* Console.log(`[migrate] ${table}: ${completed.toLocaleString()} rows`);
    }
  }
  return completed;
});

const migrateTraceEvents = (
  database: Database,
  path: string,
) => Effect.gen(function* () {
  const table: TableName = "trace_events";
  const statement = yield* fromSync(() => insertOrIgnoreStatement(database, table));
  // One SQLite transaction per batch, as before: each batch commits whole or not at all.
  const writeBatch = database.transaction((batch: JsonRow[]) => {
    for (const row of batch) statement.run(...bindRow(table, row));
  });
  const batch: JsonRow[] = [];
  const spots: JsonRow[] = [];
  let completed = 0;
  let nextProgress = PROGRESS_EVERY;

  yield* Stream.runForEach(readRows(path), (row) => Effect.gen(function* () {
    if (spots.length < 3) spots.push(row);
    batch.push(row);
    if (batch.length < BATCH_SIZE) return;
    yield* fromSync(() => writeBatch(batch));
    completed += batch.length;
    batch.length = 0;
    if (completed >= nextProgress) {
      yield* Console.log(`[migrate] trace_events: ${completed.toLocaleString()} rows`);
      while (completed >= nextProgress) nextProgress += PROGRESS_EVERY;
    }
  }));
  if (batch.length > 0) {
    yield* fromSync(() => writeBatch(batch));
    completed += batch.length;
  }
  yield* Console.log(`[migrate] trace_events: ${completed.toLocaleString()} rows complete`);
  return { rows: completed, spots };
});

function createRegistrationCompatibilityTable(database: Database): void {
  // The SQLite-first Agent Kernel replaced registrations with a local manifest.
  // This extra table retains every old registration field without changing the
  // runtime bridge or its owned schema.
  database.exec(`
    CREATE TABLE IF NOT EXISTS kernel_registrations (
      kernel_id                 TEXT PRIMARY KEY,
      display_name              TEXT NOT NULL,
      working_dir               TEXT NOT NULL,
      pi_sessions_dir           TEXT NOT NULL,
      app_base_url              TEXT,
      app_trace_url_template    TEXT,
      generic_trace_url_template TEXT,
      marker_config             TEXT NOT NULL,
      metadata                  TEXT NOT NULL,
      registered_at             TEXT NOT NULL,
      last_seen_at              TEXT NOT NULL,
      created_at                TEXT NOT NULL,
      updated_at                TEXT NOT NULL
    );
  `);
}

function createVerificationScope(database: Database): void {
  database.exec(`
    CREATE TEMP TABLE migration_scope_ids (
      table_name TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (table_name, id)
    );
  `);
}

function addVerificationIds(
  database: Database,
  table: TableName,
  rows: JsonRow[],
): void {
  const key = TABLES[table].primaryKey;
  const statement = database.query(
    "INSERT OR IGNORE INTO migration_scope_ids (table_name, id) VALUES (?, ?)",
  );
  const insertBatch = database.transaction((batch: JsonRow[]) => {
    for (const row of batch) statement.run(table, String(row[key]));
  });
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    insertBatch(rows.slice(offset, offset + BATCH_SIZE));
  }
}

function scopedSqliteCount(database: Database, table: TableName): number {
  if (table === "trace_events") {
    const row = database.query(`
      SELECT count(*) AS count
      FROM trace_events
      WHERE container_id IN (
        SELECT id FROM migration_scope_ids WHERE table_name = 'containers'
      )
    `).get() as { count: number };
    return Number(row.count);
  }
  const key = TABLES[table].primaryKey;
  const row = database.query(`
    SELECT count(*) AS count
    FROM ${table} AS destination
    JOIN migration_scope_ids AS scope
      ON scope.table_name = '${table}'
     AND scope.id = destination.${key}
  `).get() as { count: number };
  return Number(row.count);
}

function decodeSqliteRow(table: TableName, row: JsonRow): JsonRow {
  const result = { ...row };
  for (const column of TABLES[table].jsonColumns) {
    const value = result[column];
    if (typeof value === "string") result[column] = JSON.parse(value);
  }
  return result;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function printable(value: unknown): string {
  const text = canonical(value);
  return text.length <= 1_000 ? text : `${text.slice(0, 1_000)}... (${text.length} chars)`;
}

function rowDiff(expected: JsonRow, actual: JsonRow): string[] {
  const differences: string[] = [];
  for (const field of Object.keys(expected)) {
    if (canonical(expected[field]) !== canonical(actual[field])) {
      differences.push(
        `${field}: postgres=${printable(expected[field])} sqlite=${printable(actual[field])}`,
      );
    }
  }
  return differences;
}

const verifySpots = (
  database: Database,
  table: TableName,
  spots: JsonRow[],
) => Effect.gen(function* () {
  const spec = TABLES[table];
  const query = yield* fromSync(() => database.query(
    `SELECT ${spec.columns.join(", ")} FROM ${table} WHERE ${spec.primaryKey} = ?`,
  ));
  let failures = 0;
  for (const expected of spots.slice(0, 3)) {
    const key = String(expected[spec.primaryKey]);
    const raw = yield* fromSync(() => query.get(key) as JsonRow | null);
    if (!raw) {
      yield* Console.error(`[spot] ${table} ${key}: missing in SQLite`);
      failures += 1;
      continue;
    }
    const differences = yield* fromSync(() => rowDiff(expected, decodeSqliteRow(table, raw)));
    if (differences.length === 0) {
      yield* Console.log(`[spot] ${table} ${key}: OK`);
    } else {
      yield* Console.error(`[spot] ${table} ${key}: ${differences.length} field differences`);
      for (const difference of differences) yield* Console.error(`  ${difference}`);
      failures += 1;
    }
  }
  return failures;
});

function bridgeContainerShape(row: Awaited<ReturnType<typeof getContainer>>): JsonRow {
  if (!row) return {};
  return {
    id: row.id,
    kernel_id: row.kernelId,
    kind: row.kind,
    app_key: row.appKey,
    label: row.label,
    status: row.status,
    parent_container_id: row.parentContainerId,
    phase: row.phase,
    phase_vocabulary: row.phaseVocabulary,
    working_dir: row.workingDir,
    metadata: row.metadata,
    usage_input_tokens: row.usageInputTokens,
    usage_output_tokens: row.usageOutputTokens,
    usage_cache_read: row.usageCacheRead,
    usage_cache_write: row.usageCacheWrite,
    usage_cost_estimate: row.usageCostEstimate,
    created_at: row.createdAt,
    started_at: row.startedAt,
    ended_at: row.endedAt,
  };
}

const verifyBridgeRoundTrip = (settings: MigrationSettings, expected: JsonRow) => Effect.gen(function* () {
  const handle = yield* fromPromise(() => openMeleeKernelDatabase({
    databasePath: settings.sqlitePath,
    env: {},
  }));
  yield* tryFinally(Effect.gen(function* () {
    yield* fromPromise(() => ensureKernelObservabilitySchema(handle.db));
    const id = String(expected.id);
    const row = yield* fromPromise(() => getContainer(handle.db, id));
    if (!row) return yield* migrationError(`Bridge could not read migrated container ${id}`);
    const differences = rowDiff(expected, bridgeContainerShape(row));
    if (differences.length > 0) {
      return yield* migrationError(
        `Bridge container ${id} differed after round-trip:\n${differences.join("\n")}`,
      );
    }
    yield* Console.log(`[bridge] open and container round-trip ${id}: OK`);
  }), fromPromise(() => handle.close()));
});

const readSourceCounts = (path: string) => Effect.gen(function* () {
  const rows = yield* readAllRows(path);
  const [counts] = rows;
  if (rows.length !== 1 || counts === undefined) {
    return yield* migrationError(`Expected one source count row, found ${rows.length}`);
  }
  return Object.fromEntries(
    Object.keys(TABLES).map((table) => [table, Number(counts[table])]),
  ) as Record<TableName, number>;
});

const checkpointDatabase = (settings: MigrationSettings) => Effect.gen(function* () {
  const database = yield* fromSync(() => new Database(settings.sqlitePath));
  yield* fromSync(() => database.exec("PRAGMA wal_checkpoint(TRUNCATE);")).pipe(
    Effect.ensuring(Effect.sync(() => database.close())),
  );
});

const main = Effect.gen(function* () {
  const settings = yield* migrationSettings;
  if (process.argv.includes("--help")) {
    yield* printUsage(settings);
    return;
  }

  const startedAt = performance.now();
  yield* fromPromise(() => mkdir(settings.stageDir, { recursive: true }));

  const bridge = yield* fromPromise(() => openMeleeKernelDatabase({ databasePath: settings.sqlitePath, env: {} }));
  yield* tryFinally(fromPromise(() => ensureKernelObservabilitySchema(bridge.db)), fromPromise(() => bridge.close()));
  yield* Console.log(`[bootstrap] bridge opened ${settings.sqlitePath}`);
  if (settings.skipExport) {
    yield* Console.log(`[export] skipped; reading existing staged files from ${settings.stageDir}`);
  }

  const exportOrder: TableName[] = [
    "prompt_revisions",
    "containers",
    "pi_agent_sessions",
    "agent_runs",
    "kernel_registrations",
    "trace_events",
  ];
  const exportCounts = {} as Record<TableName, number>;
  let sourceCounts = {} as Record<TableName, number>;
  if (!settings.skipExport) {
    for (const table of exportOrder) {
      exportCounts[table] = yield* exportQuery(
        table,
        EXPORT_QUERIES[table],
        stagedRowsPath(settings, table),
      );
    }
    const sourceCountsPath = resolve(settings.stageDir, "source-counts.csv");
    yield* exportQuery("source counts", SOURCE_COUNTS_QUERY, sourceCountsPath);
    sourceCounts = yield* readSourceCounts(sourceCountsPath);
    for (const table of exportOrder) {
      if (exportCounts[table] !== sourceCounts[table]) {
        return yield* migrationError(
          `${table} changed during export: staged ${exportCounts[table]}, current Postgres ${sourceCounts[table]}`,
        );
      }
    }
  }

  const smallRows = {
    prompt_revisions: yield* readAllRows(stagedRowsPath(settings, "prompt_revisions")),
    containers: yield* readAllRows(stagedRowsPath(settings, "containers")),
    pi_agent_sessions: yield* readAllRows(stagedRowsPath(settings, "pi_agent_sessions")),
    agent_runs: yield* readAllRows(stagedRowsPath(settings, "agent_runs")),
    kernel_registrations: yield* readAllRows(stagedRowsPath(settings, "kernel_registrations")),
  };
  if (settings.skipExport) {
    sourceCounts = { ...VERIFIED_SOURCE_COUNTS };
    for (const table of [
      "prompt_revisions",
      "containers",
      "pi_agent_sessions",
      "agent_runs",
      "kernel_registrations",
    ] as const) {
      if (smallRows[table].length !== sourceCounts[table]) {
        return yield* migrationError(
          `${table} staged ${smallRows[table].length} rows, expected verified Postgres count ${sourceCounts[table]}`,
        );
      }
    }
  }

  const database = yield* fromSync(() => new Database(settings.sqlitePath));
  let spotFailures = 0;
  const sqliteCounts = {} as Record<TableName, number>;
  let traceSpots: JsonRow[] = [];
  yield* Effect.gen(function* () {
    yield* fromSync(() => {
      database.exec("PRAGMA journal_mode = WAL;");
      database.exec("PRAGMA synchronous = NORMAL;");
      database.exec("PRAGMA foreign_keys = ON;");
      database.exec("PRAGMA busy_timeout = 30000;");
      createRegistrationCompatibilityTable(database);
      createVerificationScope(database);
    });

    const sourceContainerIds = new Set(
      smallRows.containers.map((row) => String(row.id)),
    );
    const allowedContainerIds = yield* fromSync(() => existingIds(database, "containers", "id"));
    for (const id of sourceContainerIds) allowedContainerIds.add(id);
    yield* assertReferences(
      "containers",
      smallRows.containers,
      "parent_container_id",
      allowedContainerIds,
    );
    yield* assertReferences(
      "pi_agent_sessions",
      smallRows.pi_agent_sessions,
      "container_id",
      allowedContainerIds,
    );

    const allowedSessionIds = yield* fromSync(() => existingIds(database, "pi_agent_sessions", "id"));
    for (const row of smallRows.pi_agent_sessions) allowedSessionIds.add(String(row.id));
    yield* assertReferences(
      "pi_agent_sessions",
      smallRows.pi_agent_sessions,
      "parent_session_id",
      allowedSessionIds,
    );
    yield* assertReferences(
      "agent_runs",
      smallRows.agent_runs,
      "pi_session_id",
      allowedSessionIds,
    );
    yield* assertReferences(
      "agent_runs",
      smallRows.agent_runs,
      "container_id",
      allowedContainerIds,
    );

    const allowedRunIds = yield* fromSync(() => existingIds(database, "agent_runs", "id"));
    for (const row of smallRows.agent_runs) allowedRunIds.add(String(row.id));
    yield* assertReferences(
      "agent_runs",
      smallRows.agent_runs,
      "parent_run_id",
      allowedRunIds,
    );

    smallRows.containers = yield* parentFirst(
      smallRows.containers,
      "id",
      "parent_container_id",
    );
    smallRows.pi_agent_sessions = yield* parentFirst(
      smallRows.pi_agent_sessions,
      "id",
      "parent_session_id",
    );
    smallRows.agent_runs = yield* parentFirst(
      smallRows.agent_runs,
      "id",
      "parent_run_id",
    );

    yield* migrateRows(database, "prompt_revisions", smallRows.prompt_revisions);
    yield* migrateRows(database, "containers", smallRows.containers);
    yield* migrateRows(database, "pi_agent_sessions", smallRows.pi_agent_sessions);
    yield* migrateRows(database, "agent_runs", smallRows.agent_runs);
    yield* migrateRows(database, "kernel_registrations", smallRows.kernel_registrations);
    const traceResult = yield* migrateTraceEvents(
      database,
      stagedRowsPath(settings, "trace_events"),
    );
    traceSpots = traceResult.spots;
    if (traceResult.rows !== sourceCounts.trace_events) {
      return yield* migrationError(
        `Parsed ${traceResult.rows} trace events, expected ${sourceCounts.trace_events}`,
      );
    }

    for (const table of exportOrder) {
      if (table !== "trace_events") {
        yield* fromSync(() => addVerificationIds(database, table, smallRows[table]));
      }
      sqliteCounts[table] = yield* fromSync(() => scopedSqliteCount(database, table));
    }

    yield* Console.log("\n[counts] Postgres scoped vs SQLite");
    for (const table of exportOrder) {
      const source = sourceCounts[table];
      const destination = sqliteCounts[table];
      const status = source === destination ? "OK" : "MISMATCH";
      yield* Console.log(
        `[count] ${table}: postgres=${source.toLocaleString()} sqlite=${destination.toLocaleString()} ${status}`,
      );
      if (status !== "OK") spotFailures += 1;
    }

    const spotRows: Record<TableName, JsonRow[]> = {
      prompt_revisions: smallRows.prompt_revisions,
      containers: smallRows.containers,
      pi_agent_sessions: smallRows.pi_agent_sessions,
      agent_runs: smallRows.agent_runs,
      kernel_registrations: smallRows.kernel_registrations,
      trace_events: traceSpots,
    };
    yield* Console.log("\n[spots] field-by-field checks");
    for (const table of exportOrder) {
      spotFailures += yield* verifySpots(database, table, spotRows[table]);
    }

    const foreignKeyProblems = yield* fromSync(() => database.query("PRAGMA foreign_key_check").all());
    if (foreignKeyProblems.length > 0) {
      yield* Console.error(`[verify] foreign_key_check: ${foreignKeyProblems.length} failures`);
      yield* Console.error(JSON.stringify(foreignKeyProblems.slice(0, 10), null, 2));
      spotFailures += foreignKeyProblems.length;
    } else {
      yield* Console.log("[verify] foreign_key_check: OK");
    }
    yield* fromSync(() => database.exec("PRAGMA wal_checkpoint(TRUNCATE);"));
  }).pipe(Effect.ensuring(Effect.sync(() => database.close())));

  const firstContainer = smallRows.containers[0];
  if (smallRows.containers.length === 0 || firstContainer === undefined) {
    return yield* migrationError(`No Postgres containers matched ${SESSION_SHORT_ID}`);
  }
  yield* verifyBridgeRoundTrip(settings, firstContainer);
  yield* checkpointDatabase(settings);

  const file = yield* fromPromise(() => stat(settings.sqlitePath));
  const elapsedSeconds = (performance.now() - startedAt) / 1_000;
  yield* Console.log(`[result] runtime: ${elapsedSeconds.toFixed(1)} seconds`);
  yield* Console.log(
    `[result] SQLite size: ${file.size.toLocaleString()} bytes (${(file.size / 1024 / 1024 / 1024).toFixed(3)} GiB)`,
  );
  if (spotFailures > 0) {
    return yield* migrationError(`Verification failed with ${spotFailures} count or row differences`);
  }
  yield* Console.log("[result] migration and verification: OK");
});

runPromise(main).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
