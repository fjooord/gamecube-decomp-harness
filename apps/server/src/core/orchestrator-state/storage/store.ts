import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Config, Effect, Option, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { configureConnection, ensureSchemaEffect, verifySchemaEffect } from "./ddl.js";
import type { StorageMigrationError } from "./migrations/index.js";
import { orchestratorStateSchema } from "./schema.js";
import { withBusyRetryEffect } from "./transaction.js";

export {
  immediateTransaction,
  immediateTransactionEffect,
  withBusyRetry,
  withBusyRetryEffect,
} from "./transaction.js";

export type OrchestratorStateOrm = ReturnType<typeof createOrchestratorStateOrm>;

export interface StateStore {
  db: Database;
  orm: OrchestratorStateOrm;
  path: string;
  stateDir: string;
}

export const StateStoreCloseInfo = Schema.Struct({
  closedAt: Schema.mutableKey(Schema.String),
  stack: Schema.mutableKey(Schema.String)
})
export type StateStoreCloseInfo = typeof StateStoreCloseInfo.Type

export const OpenStateOptions = Schema.Struct({
  migrate: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
export type OpenStateOptions = typeof OpenStateOptions.Type

export const STATE_MIGRATION_MODE_ENV = "ORCHESTRATOR_STATE_MIGRATION_MODE";

interface StateStoreHandle {
  closeInfo: StateStoreCloseInfo | null;
  ownerDb: Database;
}

const stateStoreHandles = new WeakMap<StateStore, StateStoreHandle>();

function trackOwnerClose(db: Database, handle: StateStoreHandle): void {
  const close = db.close.bind(db);
  db.close = ((...args: Parameters<Database["close"]>) => {
    handle.closeInfo ??= {
      closedAt: new Date().toISOString(),
      stack: new Error("StateStore owner database closed here").stack ?? "StateStore close stack unavailable",
    };
    return close(...args);
  }) as Database["close"];
}

/**
 * Return a view that can query the owner's connection but cannot close it.
 * Native bun:sqlite methods are bound back to the owner because they reject a
 * Proxy receiver even when the proxy otherwise forwards the method unchanged.
 */
export function borrowState(owner: StateStore): StateStore {
  const handle = stateStoreHandles.get(owner) ?? { closeInfo: null, ownerDb: owner.db };
  const db = new Proxy(handle.ownerDb, {
    get(target, property) {
      if (property === "close") return () => undefined;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  const borrowed = { ...owner, db };
  stateStoreHandles.set(borrowed, handle);
  return borrowed;
}

export function stateStoreCloseInfo(store: StateStore): StateStoreCloseInfo | null {
  return stateStoreHandles.get(store)?.closeInfo ?? null;
}

export function isStateStoreClosedError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /Database has closed|Cannot use a closed database/i.test(message);
}

export function now(): string {
  return new Date().toISOString();
}

/** The current time as an ISO string, read from the Effect Clock (a test clock moves it). */
export const nowEffect: Effect.Effect<string> = Effect.map(Effect.clockWith((clock) => clock.currentTimeMillis), (millis) =>
  new Date(millis).toISOString());

export function writeSetHash(writeSet: string[]): string {
  return createHash("sha256").update(JSON.stringify(writeSet)).digest("hex");
}

export function createOrchestratorStateOrm(db: Database) {
  return drizzle(db, { schema: orchestratorStateSchema });
}

/**
 * Opens (and by default migrates) the state database under `stateDir`. The
 * migration mode reads ORCHESTRATOR_STATE_MIGRATION_MODE through Config when
 * `options.migrate` is absent. A failure closes the database it opened.
 */
export const openStateEffect = (
  stateDir: string,
  options: OpenStateOptions = {},
): Effect.Effect<StateStore, StorageMigrationError | Rejected | Config.ConfigError> =>
  Effect.gen(function* () {
    const dbPath = resolve(stateDir, "orchestrator.sqlite");
    const db = yield* fromSync(() => {
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(dirname(dbPath), { recursive: true });
      return new Database(dbPath);
    });
    const handle: StateStoreHandle = { closeInfo: null, ownerDb: db };
    trackOwnerClose(db, handle);
    return yield* Effect.gen(function* () {
      yield* withBusyRetryEffect(fromSync(() => configureConnection(db)));
      const mode = options.migrate === undefined
        ? Option.getOrUndefined(yield* Config.option(Config.String(STATE_MIGRATION_MODE_ENV)))
        : undefined;
      const migrate = options.migrate ?? mode !== "verify";
      yield* withBusyRetryEffect(migrate ? ensureSchemaEffect(db) : verifySchemaEffect(db));
      const store = { db, orm: createOrchestratorStateOrm(db), path: dbPath, stateDir };
      stateStoreHandles.set(store, handle);
      return store;
    }).pipe(Effect.onError(() => Effect.sync(() => db.close())));
  });

export function openState(stateDir: string, options: OpenStateOptions = {}): StateStore {
  return runSync(openStateEffect(stateDir, options));
}
