import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { gameKnowledgeRootEffect, knowledgeStorePath } from "../../knowledge/paths.js";
import { configureConnection } from "./ddl.js";
import { runKnowledgeStorageMigrationsEffect } from "./migrations/index.js";
import { knowledgeV2Schema } from "./schema.js";
import { withBusyRetryEffect } from "./transaction.js";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { type Config, Effect, Schema } from "effect"
import type { KnowledgeMigrationError } from "./migrations/index.js";

// KnowledgeStoreOrm stays a TypeScript type: it uses the generic type `ReturnType<typeof createKnowledgeStoreOrm>`.
export type KnowledgeStoreOrm = ReturnType<typeof createKnowledgeStoreOrm>;

export interface KnowledgeStore {
  db: Database;
  orm: KnowledgeStoreOrm;
  path: string;
  close(): void;
}

export const OpenKnowledgeStoreOptions = Schema.Union([Schema.Struct({ knowledgeRoot: Schema.mutableKey(Schema.String), gameId: Schema.mutableKey(Schema.optionalKey(Schema.Never)) }), Schema.Struct({ gameId: Schema.mutableKey(Schema.String), knowledgeRoot: Schema.mutableKey(Schema.optionalKey(Schema.Never)) })])
export type OpenKnowledgeStoreOptions = typeof OpenKnowledgeStoreOptions.Type

export function createKnowledgeStoreOrm(db: Database) {
  return drizzle(db, { schema: knowledgeV2Schema });
}

export function openKnowledgeStore(options: OpenKnowledgeStoreOptions): KnowledgeStore {
  return runSync(openKnowledgeStoreEffect(options));
}

/** Opens (and creates) the store, configures the connection and runs the migrations. A failure closes the connection. */
export const openKnowledgeStoreEffect = (
  options: OpenKnowledgeStoreOptions,
): Effect.Effect<KnowledgeStore, KnowledgeMigrationError | Config.ConfigError | Rejected> =>
  Effect.gen(function* () {
    const root = "knowledgeRoot" in options && options.knowledgeRoot !== undefined
      ? options.knowledgeRoot
      : yield* gameKnowledgeRootEffect(options.gameId);
    const dbPath = knowledgeStorePath(root);
    const db = yield* fromSync(() => {
      mkdirSync(dirname(dbPath), { recursive: true });
      return new Database(dbPath);
    });
    return yield* Effect.gen(function* () {
      yield* withBusyRetryEffect(fromSync(() => configureConnection(db)));
      yield* withBusyRetryEffect(runKnowledgeStorageMigrationsEffect(db));
      const store: KnowledgeStore = {
        db,
        orm: createKnowledgeStoreOrm(db),
        path: dbPath,
        close() {
          db.close();
        },
      };
      return store;
    }).pipe(Effect.onError(() => Effect.sync(() => db.close())));
  });

export { immediateTransaction, immediateTransactionEffect, withBusyRetry, withBusyRetryEffect } from "./transaction.js";
