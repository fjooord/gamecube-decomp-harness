import { Effect } from "effect";
import { fromSync } from "@server/core/shared/run";
import { effectMigration, type StorageMigration, StorageMigrationError } from "./types.js";
import { databaseFingerprints } from "./007-retire-cycle-ownership.js";

const fail = (message: string) => new StorageMigrationError({ message });

/** Rename stored state without rewriting payloads, events, or historical migration identities. */
export const harnessStateNamesMigration: StorageMigration = effectMigration({
  version: 10,
  name: "harness_state_names",
  upEffect: (db) => Effect.gen(function* () {
    const old = yield* fromSync(() => db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='continuing_harness'").get());
    if (!old) {
      const state = yield* fromSync(() => db.query("SELECT name FROM pragma_table_info('harness_state') WHERE name='state_json'").get());
      const dispatch = yield* fromSync(() => db.query("SELECT name FROM pragma_table_info('dispatch_state') WHERE name='active_workflow_json'").get());
      if (!state || !dispatch) return yield* fail("Harness and dispatch state schema is incomplete");
      return;
    }
    const before = yield* fromSync(() => databaseFingerprints(db));
    const after = yield* fromSync(() => {
      db.exec("ALTER TABLE harness_state RENAME TO dispatch_state; ALTER TABLE continuing_harness RENAME TO harness_state;");
      return databaseFingerprints(db);
    });
    for (const [name, expected] of Object.entries(before)) {
      const target = name === "harness_state" ? "dispatch_state" : name === "continuing_harness" ? "harness_state" : name;
      const actual = after[target];
      if (!actual || JSON.stringify(actual) !== JSON.stringify(expected)) return yield* fail(`State rename changed stored values in ${name}`);
    }
    if (yield* fromSync(() => db.query("PRAGMA foreign_key_check").all().length)) return yield* fail("State rename failed foreign-key verification");
    yield* fromSync(() => db.query("INSERT INTO historical_migration_checkpoints VALUES(10,?,?,?)").run(new Date().toISOString(), JSON.stringify(before), JSON.stringify(after)));
  }),
});
