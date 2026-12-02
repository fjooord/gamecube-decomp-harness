/**
 * Operator runbook: accept a changed game configuration (sandbox.json snapshot,
 * build.json validation keys) for the current accepted head without a Sync.
 *
 * Build, evidence and source readiness stay as they are: the head did not
 * change. The sandbox gate goes back to pending so `validate-sandbox` has to
 * prove the new snapshot before Run admission.
 *
 *   bun runbooks/source-fidelity/adopt-configuration.ts --game sms --reason "..." [--dry-run]
 */
import { Console, Data, Effect } from "effect";
import { resolveGameEffect } from "../../apps/server/src/core/game-registry/resolver.ts";
import { gameConfigurationRevision } from "../../apps/server/src/core/game-registry/config-revision.ts";
import { openStateEffect } from "../../apps/server/src/core/orchestrator-state/index.ts";
import { getHarnessStateEffect, transitionHarnessStateEffect } from "../../apps/server/src/core/harness-state/state.ts";
import { fromSync, runPromise } from "../../apps/server/src/core/shared/run.ts";

/** The runbook refused: the harness is not in a state it can adopt from. */
class RunbookError extends Data.TaggedError("RunbookError")<{ readonly message: string }> {}

const argOf = (key: string) => { const index = process.argv.indexOf(key); return index >= 0 ? process.argv[index + 1] : undefined; };
const gameId = argOf("--game") ?? "sms";
const reason = argOf("--reason") ?? "game configuration changed";
const dryRun = process.argv.includes("--dry-run");

const main = Effect.gen(function* () {
  const game = yield* resolveGameEffect({ gameId });
  const config = yield* fromSync(() => gameConfigurationRevision(game));
  const store = yield* openStateEffect(game.stateDir);
  yield* Effect.gen(function* () {
    const state = yield* getHarnessStateEffect(store.db, gameId);
    if (!state?.source.head) return yield* new RunbookError({ message: `harness ${gameId} has no accepted head; run the initial Sync instead` });
    yield* Console.log("before:", { revision: state.identity.revision, head: state.source.head.slice(0, 8), config: state.source.configuration_revision.slice(0, 8), readiness: state.readiness, workflow: state.execution.workflow });
    if (state.source.configuration_revision === config) return yield* Console.log("configuration revision unchanged:", config.slice(0, 8));
    if (state.execution.workflow !== "none") return yield* new RunbookError({ message: `harness workflow is ${state.execution.workflow}; settle it before adopting configuration` });
    yield* Console.log("configuration revision:", state.source.configuration_revision.slice(0, 8), "->", config.slice(0, 8));
    if (dryRun) return yield* Console.log("dry run: no change");
    const next = yield* transitionHarnessStateEffect(store.db, {
      gameId,
      expectedRevision: state.identity.revision,
      commandId: `operator-configuration-adoption:${config}`,
      patch: {
        source: { configuration_revision: config },
        readiness: { build: state.readiness.build, evidence: state.readiness.evidence, sources: state.readiness.sources, sandbox: "pending" },
      },
      boundary: {
        eventId: `operator-configuration-adoption:${config}`,
        kind: "remote_application",
        outcome: "operator_configuration_adopted",
        runId: state.history.run_id ?? null,
        epochId: state.history.epoch_id ?? null,
        evidence: { reason, configuration_prior: state.source.configuration_revision, configuration_accepted: config, sandbox: game.sandbox },
      },
    });
    yield* Console.log("after:", { revision: next.identity.revision, config: next.source.configuration_revision.slice(0, 8), readiness: next.readiness });
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
