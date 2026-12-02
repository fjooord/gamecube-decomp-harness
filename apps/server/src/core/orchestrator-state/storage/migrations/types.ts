import type { Database } from "bun:sqlite";
import { Data, type Effect } from "effect";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";

/** A migration found the stored state in a shape it must not change. */
export class StorageMigrationError extends Data.TaggedError("StorageMigrationError")<{ readonly message: string }> {}

export interface StorageMigration {
  readonly version: number;
  readonly name: string;
  up(db: Database): void;
  /** The Effect form of `up`. SQLite errors fail with Rejected. */
  upEffect(db: Database): Effect.Effect<void, StorageMigrationError | Rejected>;
}

/** A migration whose steps are plain SQLite calls: a SQLite throw fails with Rejected. */
export const syncMigration = (spec: { readonly version: number; readonly name: string; up(db: Database): void }): StorageMigration => ({
  version: spec.version,
  name: spec.name,
  up: (db) => spec.up(db),
  upEffect: (db) => fromSync(() => spec.up(db)),
});

/** A migration written as an Effect. `up` runs it and throws its failure, as before the port. */
export const effectMigration = (spec: {
  readonly version: number;
  readonly name: string;
  upEffect(db: Database): Effect.Effect<void, StorageMigrationError | Rejected>;
}): StorageMigration => ({
  version: spec.version,
  name: spec.name,
  up: (db) => runSync(spec.upEffect(db)),
  upEffect: (db) => spec.upEffect(db),
});
