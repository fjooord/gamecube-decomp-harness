import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Data, Effect } from "effect";
import { fromSync, type Rejected, runSync, tryCatch } from "@server/core/shared/run";
import { configureConnection } from "../../ddl.js";
import { immediateTransactionEffect } from "../../transaction.js";
import { runStorageMigrationsEffect } from "../index.js";
import { databaseFingerprints } from "../007-retire-cycle-ownership.js";

/** The state rename cannot run on this database, or it failed after the backup. */
export class StateRenameError extends Data.TaggedError("StateRenameError")<{ readonly message: string; readonly cause?: unknown }> {}

const fail = (message: string) => new StateRenameError({ message });

const requirePaused = (db: Database): Effect.Effect<number, StateRenameError | Rejected> =>
  Effect.gen(function* () {
    const version = (yield* fromSync(() => db.query("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number })).version;
    if (version !== 9 && version !== 10) return yield* fail(`Expected schema v9 or v10, found v${version}`);
    const ownerTable = version === 9 ? "continuing_harness" : "harness_state";
    const dispatchTable = version === 9 ? "harness_state" : "dispatch_state";
    const rows = yield* fromSync(() => db.query(`SELECT state_json FROM ${ownerTable}`).all() as Array<{ state_json: string }>);
    for (const row of rows) {
      const state = yield* fromSync(() => JSON.parse(row.state_json));
      if (state.execution.desired !== "paused" || state.execution.workflow !== "none") return yield* fail("Pause harness execution before renaming state");
    }
    if (yield* fromSync(() => db.query(`SELECT 1 FROM ${dispatchTable} WHERE active_workflow_json IS NOT NULL LIMIT 1`).get())) return yield* fail("Settle dispatch leases before renaming state");
    return version;
  });

const withDatabase = <A, E>(open: () => Database, use: (db: Database) => Effect.Effect<A, E>): Effect.Effect<A, E | Rejected> =>
  Effect.acquireUseRelease(fromSync(open), use, (db) => Effect.sync(() => db.close()));

export const renameHarnessStateEffect = (stateDir: string, apply = false) =>
  Effect.gen(function* () {
    const dbPath = resolve(stateDir, "orchestrator.sqlite");
    const preview = yield* withDatabase(() => new Database(dbPath, { readonly: true }), (snapshot) => Effect.gen(function* () {
      const version = yield* requirePaused(snapshot);
      if (!apply || version === 10) {
        const verification = yield* fromSync(() => databaseFingerprints(snapshot));
        return { kind: "done", done: { mode: apply ? "apply" : "preview", version, alreadyMigrated: version === 10, verification } } as const;
      }
      const backupPath = `${dbPath}.before-state-rename-${randomUUID()}.sqlite`;
      yield* fromSync(() => snapshot.query("VACUUM INTO ?").run(backupPath));
      return { kind: "apply", backupPath } as const;
    }));
    if (preview.kind === "done") return preview.done;
    const backupPath = preview.backupPath;
    return yield* withDatabase(() => new Database(dbPath, { readwrite: true }), (db) => tryCatch(
      Effect.gen(function* () {
        yield* fromSync(() => configureConnection(db));
        yield* immediateTransactionEffect(db, Effect.gen(function* () {
          yield* requirePaused(db);
          yield* runStorageMigrationsEffect(db);
        }));
        const integrity = yield* fromSync(() => db.query("PRAGMA integrity_check").all());
        const foreignKeys = yield* fromSync(() => db.query("PRAGMA foreign_key_check").all());
        if (JSON.stringify(integrity) !== JSON.stringify([{ integrity_check: "ok" }]) || foreignKeys.length) return yield* fail("Post-rename SQLite integrity verification failed");
        const verification = yield* fromSync(() => databaseFingerprints(db));
        return { mode: "apply", version: 10, backupPath, integrity, foreignKeys, verification };
      }),
      (cause) => Effect.fail(new StateRenameError({ message: `State rename failed; original database backup: ${backupPath}`, cause })),
    ));
  });

export function renameHarnessState(stateDir: string, apply = false) {
  return runSync(renameHarnessStateEffect(stateDir, apply));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 3 || !["--preview", "--apply"].includes(args[0] ?? "") || args[1] !== "--state-dir" || args[2] === undefined) {
    console.error("Usage: rename-harness-state.ts --preview|--apply --state-dir PATH");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(renameHarnessState(args[2], args[0] === "--apply"), null, 2));
  }
}
