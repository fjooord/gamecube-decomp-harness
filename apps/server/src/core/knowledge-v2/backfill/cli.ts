import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameKnowledgeRootEffect, knowledgeIndexPath } from "@server/core/knowledge/paths.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { resolveKnowledgeCheckout } from "../checkout.js";
import {
  openKnowledgeIndexDb,
  type KnowledgeIndexDb,
} from "../index/db.js";
import { openKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import { runBackfillEffect } from "./runner.js";
import { underTestRunner } from "../summarizer-job/under-test-runner.js";
import { Console, Data, Effect, Schema } from "effect"

/** A kg2-backfill argument is invalid, or the run would touch the default knowledge root under a test runner. */
export class BackfillCliError extends Data.TaggedError("BackfillCliError")<{ readonly message: string }> {}

const cliError = (message: string) => new BackfillCliError({ message });

const BackfillStatus = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  logPath: Schema.mutableKey(Schema.String),
  passesLogged: Schema.mutableKey(Schema.Number),
  passesCompleted: Schema.mutableKey(Schema.Number),
  passesFailed: Schema.mutableKey(Schema.Number),
  malformedLogLines: Schema.mutableKey(Schema.Number),
  indexedTargets: Schema.mutableKey(Schema.Number),
  indexedEntities: Schema.mutableKey(Schema.Number)
})
type BackfillStatus = typeof BackfillStatus.Type

const SubjectIndexCounts = Schema.Struct({
  targets: Schema.mutableKey(Schema.Number),
  entities: Schema.mutableKey(Schema.Number)
})
type SubjectIndexCounts = typeof SubjectIndexCounts.Type

export function kg2Backfill(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2BackfillEffect(globals, args));
}

export const kg2BackfillEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const runId = yield* requiredStringArg(args, "--run-id");
  const stopFile = resolve(globals.stateDir, "knowledge_v2", "backfill", `${runId}.stop`);

  if (args.get("--stop") === true) {
    yield* fromSync(() => {
      mkdirSync(dirname(stopFile), { recursive: true });
      closeSync(openSync(stopFile, "a"));
    });
    yield* Console.log(`Stop requested for kg2-backfill run ${runId}: ${stopFile}`);
    return;
  }

  const explicitRoot = yield* optionalStringArg(args, "--knowledge-root");
  const gameId = globals.gameId ?? "melee";
  const knowledgeRoot = explicitRoot === undefined ? yield* gameKnowledgeRootEffect(gameId) : resolve(explicitRoot);
  if (args.get("--status") === true) {
    const store = yield* fromSync(() => explicitRoot === undefined ? openKnowledgeStore({ gameId }) : openKnowledgeStore({ knowledgeRoot }));
    yield* Effect.gen(function* () {
      const status = yield* fromSync(() => readStatus(store, globals.stateDir, runId));
      if (args.get("--json") === true) yield* Console.log(JSON.stringify(status));
      else yield* printStatus(status);
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
    return;
  }

  const dryRun = args.get("--dry-run") === true;
  if (explicitRoot === undefined && !dryRun && (yield* underTestRunner)) {
    return yield* cliError(
      "kg2-backfill refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>",
    );
  }

  const limit = yield* optionalNonNegativeIntegerArg(args, "--limit");
  const shard = yield* optionalShardArg(args, "--shard");
  const concurrency = yield* positiveIntegerArg(args, "--concurrency", 4);
  const maxConsecutiveFailures = yield* positiveIntegerArg(args, "--max-consecutive-failures", 5);
  const minDirectScore = yield* optionalNonNegativeNumberArg(args, "--min-direct-score");
  const explicitCheckoutRoot = yield* optionalStringArg(args, "--checkout-root");
  const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
    gameId,
    stateDir: globals.stateDir,
    ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
  }));
  yield* Console.log(`[kg2-backfill] checkout ${checkout.checkoutRoot} @ ${checkout.headRevision} (${checkout.source})`);
  const store = yield* fromSync(() => explicitRoot === undefined ? openKnowledgeStore({ gameId }) : openKnowledgeStore({ knowledgeRoot }));
  yield* Effect.gen(function* () {
    const indexDb: KnowledgeIndexDb | undefined = existsSync(knowledgeIndexPath(knowledgeRoot))
      ? yield* fromSync(() => openKnowledgeIndexDb({ knowledgeRoot }))
      : undefined;
    // An explicit root is the game knowledge root for the run's tools, restored after it.
    const restoreKnowledgeRoot = explicitRoot === undefined
      ? () => {}
      : applyProcessEnvPatch({ ORCH_GAME_KNOWLEDGE_ROOT: knowledgeRoot });
    yield* runBackfillEffect(store, {
      runId,
      limit,
      shard,
      concurrency,
      maxConsecutiveFailures,
      minDirectScore,
      dryRun,
      stopFile,
      globals,
      checkoutRoot: checkout.checkoutRoot,
      headRevision: checkout.headRevision,
      indexDb,
      prsRoot: resolve(knowledgeRoot, "sources/code_context/past_prs/data/prs"),
    }).pipe(Effect.ensuring(Effect.sync(() => {
      restoreKnowledgeRoot();
      indexDb?.close();
    })));
  }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
});

function readStatus(store: KnowledgeStore, stateDir: string, runId: string): BackfillStatus {
  const logPath = resolve(stateDir, "knowledge_v2", "backfill", runId, "run-log.jsonl");
  let passesLogged = 0;
  let passesFailed = 0;
  let malformedLogLines = 0;
  if (existsSync(logPath)) {
    for (const line of readFileSync(logPath, "utf8").split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      try {
        const entry: unknown = JSON.parse(line);
        if (!isJsonObject(entry)) {
          malformedLogLines += 1;
          continue;
        }
        passesLogged += 1;
        if ("error" in entry && entry.error !== null && entry.error !== undefined) passesFailed += 1;
      } catch {
        malformedLogLines += 1;
      }
    }
  }
  const indexed = store.db.query<SubjectIndexCounts, []>(`
    SELECT
      COUNT(target_id) AS targets,
      COUNT(entity_id) AS entities
    FROM subject_index_state
  `).get() ?? { targets: 0, entities: 0 };
  return {
    runId,
    logPath,
    passesLogged,
    passesCompleted: passesLogged - passesFailed,
    passesFailed,
    malformedLogLines,
    indexedTargets: indexed.targets,
    indexedEntities: indexed.entities,
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const printStatus = (status: BackfillStatus): Effect.Effect<void> =>
  Console.log(
    `kg2-backfill ${status.runId}: ${status.passesCompleted} completed, ${status.passesFailed} failed, `
      + `${status.indexedTargets} targets indexed, ${status.indexedEntities} entities indexed, `
      + `${status.malformedLogLines} malformed log lines`,
  );

const requiredStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string, BackfillCliError> => {
  const value = args.get(name);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string | undefined, BackfillCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalNonNegativeIntegerArg = (args: Map<string, string | true>, name: string): Effect.Effect<number | undefined, BackfillCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return Effect.fail(cliError(`${name} requires a non-negative integer`));
  return Effect.succeed(Number(value));
};

const optionalShardArg = (
  args: Map<string, string | true>,
  name: string,
): Effect.Effect<{ index: number; count: number } | undefined, BackfillCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  const match = typeof value === "string" ? /^(\d+)\/([1-9]\d*)$/.exec(value) : null;
  if (match === null) {
    return Effect.fail(cliError(`${name} requires i/n with integers satisfying 0 <= i < n and n >= 1`));
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index >= count) {
    return Effect.fail(cliError(`${name} requires i/n with integers satisfying 0 <= i < n and n >= 1`));
  }
  return Effect.succeed({ index, count });
};

const positiveIntegerArg = (args: Map<string, string | true>, name: string, fallback: number): Effect.Effect<number, BackfillCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(fallback);
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return Effect.fail(cliError(`${name} requires a positive integer`));
  return Effect.succeed(Number(value));
};

const optionalNonNegativeNumberArg = (args: Map<string, string | true>, name: string): Effect.Effect<number | undefined, BackfillCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a non-negative number`));
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return Effect.fail(cliError(`${name} requires a non-negative number`));
  return Effect.succeed(parsed);
};
