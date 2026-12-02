// Temporary phase-3 PoC helper: fail an abandoned run and release its dispatch lease.
import { randomUUID } from "node:crypto";
import { openState } from "@server/core/orchestrator-state";
import { releaseDispatch } from "@server/core/harness-state";
import { getRun, updateRunStatus } from "@server/core/harness-runtime/run-state/runs.js";
import { immediateTransaction } from "@server/core/orchestrator-state/storage/transaction.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The PoC helper was called without its arguments. */
class PocUsageError extends Data.TaggedError("PocUsageError")<{ readonly message: string }> {}

const main = Effect.gen(function* () {
  const [stateDir, runId, leaseId] = process.argv.slice(2);
  if (!stateDir || !runId || !leaseId) return yield* new PocUsageError({ message: "usage: bun poc-release.ts <stateDir> <runId> <leaseId>" });
  const store = yield* fromSync(() => openState(stateDir));
  const commandId = `command-poc-release-${randomUUID()}`;
  yield* Effect.gen(function* () {
    // The sync transaction body stays as it was: the run update and the lease release share one BEGIN IMMEDIATE.
    yield* fromSync(() => immediateTransaction(store.db, () => {
      const run = getRun(store, runId);
      if (run && run.status === "active") {
        updateRunStatus(store, runId, "failed", "operator", { commandId });
      }
      releaseDispatch(store, {
        leaseId,
        gameId: "melee",
        actor: "operator",
        commandId,
        causationId: commandId,
        correlationId: runId,
      });
    }));
    yield* Console.log(JSON.stringify({ released: leaseId, run: runId }));
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

await runPromise(main);
