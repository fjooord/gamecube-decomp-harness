import type { Database } from "bun:sqlite";
import { Effect, type Result } from "effect";
import { fromSync, type Rejected } from "@server/core/shared/run";
import { immediateTransactionEffect } from "../orchestrator-state/storage/transaction.js";

/**
 * Runs `body` in a BEGIN IMMEDIATE transaction (or the caller's open one). The
 * body returns its typed failure as a Result; a typed failure or a throw
 * (SQLite, an invariant, a facade of another module) rolls the transaction
 * back. A throw fails with Rejected.
 */
export const transact = <A, E>(db: Database, body: () => Result.Result<A, E>): Effect.Effect<A, E | Rejected> =>
  immediateTransactionEffect(db, fromResultSync(body));

/** Runs a sync step that returns its typed failure as a Result; a throw fails with Rejected. */
export const fromResultSync = <A, E>(body: () => Result.Result<A, E>): Effect.Effect<A, E | Rejected> =>
  fromSync(body).pipe(Effect.flatMap(Effect.fromResult));
