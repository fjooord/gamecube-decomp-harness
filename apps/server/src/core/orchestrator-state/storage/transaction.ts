import type { Database } from "bun:sqlite";
import { type Cause, Effect, Scheduler } from "effect";
import { fromSync, reason, type Rejected, runSync } from "@server/core/shared/run";

const SQLITE_BUSY_RETRY_ATTEMPTS = 8;
const SQLITE_BUSY_RETRY_BASE_MS = 25;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("database is locked") || message.includes("SQLITE_BUSY") || message.includes("SQLITE_LOCKED");
}

const isBusyCause = (cause: Cause.Cause<unknown>): boolean => isBusyError(reason(cause));

/**
 * Runs `operation` again while it fails (or dies) with a SQLite busy error, up
 * to SQLITE_BUSY_RETRY_ATTEMPTS times. The backoff sleeps synchronously, so a
 * sync operation stays sync and its facade can run it with runSync.
 */
export const withBusyRetryEffect = <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const attempt = (count: number): Effect.Effect<A, E, R> =>
    operation.pipe(
      Effect.catchCause((cause) => {
        if (!isBusyCause(cause) || count >= SQLITE_BUSY_RETRY_ATTEMPTS) return Effect.failCause(cause);
        const backoff = SQLITE_BUSY_RETRY_BASE_MS * 2 ** count;
        const jitter = Math.floor(Math.random() * SQLITE_BUSY_RETRY_BASE_MS);
        return Effect.sync(() => sleepSync(backoff + jitter)).pipe(Effect.andThen(attempt(count + 1)));
      }),
    );
  return attempt(0);
};

export function withBusyRetry<T>(operation: () => T): T {
  return runSync(withBusyRetryEffect(fromSync(operation)));
}

/**
 * Run a transaction without a scheduler yield. Under runPromise a fiber yields
 * to the event loop after a set number of operations; inside BEGIN..COMMIT that
 * would let other work run statements on the same connection mid-transaction.
 * The sync bodies before the port could not be interrupted that way.
 */
export const withoutYield = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Scheduler.PreventSchedulerYield, true);

/**
 * Runs `operation` in a BEGIN IMMEDIATE transaction. A failure or defect of the
 * operation rolls the transaction back; success commits it. SQLite errors of
 * BEGIN and COMMIT fail with Rejected.
 */
export const immediateTransactionEffect = <A, E, R>(
  db: Database,
  operation: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Rejected, R> =>
  Effect.suspend(() => {
    // Domain commands compose smaller state-machine primitives. When an outer
    // command already owns BEGIN IMMEDIATE, participate in that transaction so
    // the combined lease + workflow transition commits or rolls back together.
    if (db.inTransaction) return operation;
    return withoutYield(withBusyRetryEffect(
      fromSync(() => db.exec("BEGIN IMMEDIATE")).pipe(
        Effect.andThen(
          operation.pipe(
            Effect.tap(() => fromSync(() => db.exec("COMMIT"))),
            // Preserve the original error; rollback failures are secondary.
            Effect.onError(() => Effect.ignore(fromSync(() => db.exec("ROLLBACK")))),
          ),
        ),
      ),
    ));
  });

export function immediateTransaction<T>(db: Database, operation: () => T): T {
  return runSync(immediateTransactionEffect(db, fromSync(operation)));
}
