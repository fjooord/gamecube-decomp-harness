// Temporary phase-3 PoC helper: activate the disposable run and print the dispatch lease id.
import { randomUUID } from "node:crypto";
import { openState } from "@server/core/orchestrator-state";
import { activateRunEffect } from "@server/core/harness-runtime/phases/running/run-control.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The PoC helper was called without its arguments. */
class PocUsageError extends Data.TaggedError("PocUsageError")<{ readonly message: string }> {}

const main = Effect.gen(function* () {
  const [stateDir, runId] = process.argv.slice(2);
  if (!stateDir || !runId) return yield* new PocUsageError({ message: "usage: bun poc-activate.ts <stateDir> <runId>" });
  const store = yield* fromSync(() => openState(stateDir));
  yield* Effect.gen(function* () {
    const activation = yield* activateRunEffect({
      actor: "operator",
      commandId: `command-poc-activate-${randomUUID()}`,
      gameId: "melee",
      reason: "daytona phase-3 live PoC (disposable state dir)",
      runId,
      store,
    });
    yield* Console.log(JSON.stringify({ leaseId: activation.leaseId, status: activation.run.status }));
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

await runPromise(main);
