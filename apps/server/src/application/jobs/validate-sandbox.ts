import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { resolveGame } from "@server/core/game-registry/resolver.js";
import { validateHarnessSandboxEffect } from "@server/core/harness-state/sandbox-validation.js";
import { openState } from "@server/core/orchestrator-state";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** validate-sandbox was called without a game. */
export class ValidateSandboxUsageError extends Data.TaggedError("ValidateSandboxUsageError")<{ readonly message: string }> {}

export function validateSandbox(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(validateSandboxEffect(globals, args));
}

export const validateSandboxEffect = (globals: GlobalArgs, _args: Map<string, string | true>) => Effect.gen(function* () {
  if (!globals.game) return yield* new ValidateSandboxUsageError({ message: "validate-sandbox requires --game <id>" });
  const game = globals.game;
  const profile = globals.sandboxProfile;
  const store = yield* fromSync(() => openState(game.stateDir));
  yield* Effect.gen(function* () {
    const result = yield* validateHarnessSandboxEffect({
      store,
      game,
      ...(profile === undefined ? {} : { profile }),
      reloadGame: () => resolveGame({ gameId: game.gameId, orchestratorRoot: game.orchestratorRoot })!,
    });
    yield* Console.log(JSON.stringify(result, null, 2));
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});
