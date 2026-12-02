import { resolve } from "node:path";

import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { openKnowledgeStore } from "../storage/store.js";
import { underTestRunner } from "../summarizer-job/under-test-runner.js";
import { runRenarrateEffect, type RenarrateOutcome } from "./runner.js";

const OUTCOMES = new Set<RenarrateOutcome>(["match", "improvement", "no_change", "error"]);

/** A kg2-renarrate argument is invalid, or the run would touch the default knowledge root under a test runner. */
export class RenarrateCliError extends Data.TaggedError("RenarrateCliError")<{ readonly message: string }> {}

const cliError = (message: string) => new RenarrateCliError({ message });

export function kg2Renarrate(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2RenarrateEffect(globals, args));
}

export const kg2RenarrateEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.gen(function* () {
    const runId = new Date().toISOString().replace(/[:.]/g, "-");
    const limit = yield* optionalNonNegativeInteger(args, "--limit");
    const concurrency = yield* positiveInteger(args, "--concurrency", 4);
    const dryRun = args.get("--dry-run") === true;
    const stopFileArg = yield* optionalString(args, "--stop-file");
    const outcome = yield* optionalOutcome(args, "--outcome");
    const workerStateId = yield* optionalString(args, "--worker-state-id");
    const knowledgeRoot = yield* optionalString(args, "--knowledge-root");
    if (knowledgeRoot === undefined && (yield* underTestRunner)) {
      return yield* cliError("kg2-renarrate refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>");
    }
    const knowledge = yield* fromSync(() => knowledgeRoot === undefined
      ? openKnowledgeStore({ gameId: globals.game?.gameId ?? globals.gameId ?? "melee" })
      : openKnowledgeStore({ knowledgeRoot: resolve(knowledgeRoot) }));
    yield* Effect.gen(function* () {
      const orchestrator = yield* openStateEffect(globals.stateDir);
      yield* runRenarrateEffect(knowledge, {
        runId,
        globals,
        orchestratorStore: orchestrator,
        limit,
        concurrency,
        dryRun,
        stopFile: stopFileArg === undefined ? undefined : resolve(stopFileArg),
        outcome,
        workerStateId,
      }).pipe(Effect.ensuring(Effect.sync(() => orchestrator.db.close())));
    }).pipe(Effect.ensuring(Effect.sync(() => knowledge.close())));
  });

const optionalString = (args: Map<string, string | true>, name: string): Effect.Effect<string | undefined, RenarrateCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalNonNegativeInteger = (args: Map<string, string | true>, name: string): Effect.Effect<number | undefined, RenarrateCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return Effect.fail(cliError(`${name} requires a non-negative integer`));
  return Effect.succeed(Number(value));
};

const positiveInteger = (args: Map<string, string | true>, name: string, fallback: number): Effect.Effect<number, RenarrateCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(fallback);
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return Effect.fail(cliError(`${name} requires a positive integer`));
  return Effect.succeed(Number(value));
};

const optionalOutcome = (args: Map<string, string | true>, name: string): Effect.Effect<RenarrateOutcome | undefined, RenarrateCliError> =>
  optionalString(args, name).pipe(Effect.flatMap((value) => {
    if (value === undefined) return Effect.succeed(undefined);
    if (!OUTCOMES.has(value as RenarrateOutcome)) return Effect.fail(cliError(`${name} requires match, improvement, no_change, or error`));
    return Effect.succeed(value as RenarrateOutcome);
  }));
