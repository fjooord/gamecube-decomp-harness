import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameKnowledgeRootEffect } from "@server/core/knowledge/paths.js";
import { fromSync, runPromise, runSync } from "@server/core/shared/run";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { resolveKnowledgeCheckout } from "../checkout.js";
import { openKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import {
  LIBRARIAN_PATHWAYS,
  librarianRunDirectory,
  librarianStopFile,
  runLibrarianConsumerEffect,
} from "./consumer.js";
import type { LibrarianPathway } from "./context.js";
import { underTestRunner } from "../summarizer-job/under-test-runner.js";
import { Console, Data, Effect, Schema } from "effect"

/** A kg2-librarian argument is invalid, or the run would touch the default knowledge root under a test runner. */
export class LibrarianCliError extends Data.TaggedError("LibrarianCliError")<{ readonly message: string }> {}

const cliError = (message: string) => new LibrarianCliError({ message });

// LibrarianCliArgs stays a TypeScript type: it uses the imported type LibrarianPathway.
export interface LibrarianCliArgs {
  runId: string;
  stop: boolean;
  status: boolean;
  json: boolean;
  dryRun: boolean;
  limit?: number | undefined;
  concurrency: number;
  pathway?: LibrarianPathway | undefined;
  taskId?: string | undefined;
  knowledgeRoot?: string | undefined;
  checkoutRoot?: string | undefined;
}

// LibrarianStatus stays a TypeScript type: it uses the imported type LibrarianPathway.
export interface LibrarianStatus {
  runId: string;
  logPath: string;
  passesLogged: number;
  passesCompleted: number;
  passesFailed: number;
  tasksSplit: number;
  driftGates: { skipped: number; clean: number; released: number; warned: number };
  validationGates: { clean: number; retried: number; warned: number };
  followUpsEnqueued: number;
  malformedLogLines: number;
  queue: Record<LibrarianPathway, { queued: number; claimed: number; done: number }>;
  indexedTargets: number;
  indexedEntities: number;
}

// QueueCountRow stays a TypeScript type: it uses the imported type LibrarianPathway.
interface QueueCountRow {
  pathway: LibrarianPathway;
  queued: number;
  claimed: number;
  done: number;
}

const SubjectIndexCounts = Schema.Struct({
  targets: Schema.mutableKey(Schema.Number),
  entities: Schema.mutableKey(Schema.Number)
})
type SubjectIndexCounts = typeof SubjectIndexCounts.Type

export function parseLibrarianArgs(args: Map<string, string | true>): LibrarianCliArgs {
  return runSync(parseLibrarianArgsEffect(args));
}

export const parseLibrarianArgsEffect = (args: Map<string, string | true>): Effect.Effect<LibrarianCliArgs, LibrarianCliError> =>
  Effect.gen(function* () {
    const runId = yield* requiredStringArg(args, "--run-id");
    const pathwayArg = yield* optionalStringArg(args, "--pathway");
    let pathway: LibrarianPathway | undefined;
    if (pathwayArg !== undefined) {
      if (!(LIBRARIAN_PATHWAYS as readonly string[]).includes(pathwayArg)) {
        return yield* cliError(`--pathway must be one of: ${LIBRARIAN_PATHWAYS.join(", ")}`);
      }
      pathway = pathwayArg as LibrarianPathway;
    }
    return {
      runId,
      stop: args.get("--stop") === true,
      status: args.get("--status") === true,
      json: args.get("--json") === true,
      dryRun: args.get("--dry-run") === true,
      limit: yield* optionalNonNegativeIntegerArg(args, "--limit"),
      concurrency: yield* positiveIntegerArg(args, "--concurrency", 4),
      pathway,
      taskId: yield* optionalStringArg(args, "--task"),
      knowledgeRoot: yield* optionalStringArg(args, "--knowledge-root"),
      checkoutRoot: yield* optionalStringArg(args, "--checkout-root"),
    };
  });

export function kg2Librarian(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2LibrarianEffect(globals, args));
}

export const kg2LibrarianEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const parsed = yield* parseLibrarianArgsEffect(args);
  const stopFile = librarianStopFile(globals.stateDir, parsed.runId);

  if (parsed.stop) {
    yield* fromSync(() => {
      mkdirSync(dirname(stopFile), { recursive: true });
      closeSync(openSync(stopFile, "a"));
    });
    yield* Console.log(`Stop requested for kg2-librarian run ${parsed.runId}: ${stopFile}`);
    return;
  }

  if (!parsed.status && parsed.knowledgeRoot === undefined && (yield* underTestRunner)) {
    return yield* cliError("kg2-librarian refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>");
  }

  const gameId = globals.game?.gameId ?? globals.gameId ?? "melee";
  const knowledgeRoot = parsed.knowledgeRoot === undefined
    ? yield* gameKnowledgeRootEffect(gameId)
    : resolve(parsed.knowledgeRoot);
  const open = fromSync((): KnowledgeStore => parsed.knowledgeRoot === undefined
    ? openKnowledgeStore({ gameId })
    : openKnowledgeStore({ knowledgeRoot }));

  if (parsed.status) {
    const store = yield* open;
    yield* Effect.gen(function* () {
      const status = yield* fromSync(() => readStatus(store, globals.stateDir, parsed.runId));
      if (parsed.json) yield* Console.log(JSON.stringify(status));
      else yield* printStatus(status);
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
    return;
  }

  const explicitCheckoutRoot = parsed.checkoutRoot;
  const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
    gameId,
    stateDir: globals.stateDir,
    ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
  }));
  yield* Console.log(`[kg2-librarian] checkout ${checkout.checkoutRoot} @ ${checkout.headRevision} (${checkout.source})`);

  const store = yield* open;
  // An explicit root is the game knowledge root for the run's tools, restored after it.
  const restoreKnowledgeRoot = parsed.knowledgeRoot === undefined
    ? () => {}
    : applyProcessEnvPatch({ ORCH_GAME_KNOWLEDGE_ROOT: knowledgeRoot });
  yield* runLibrarianConsumerEffect(store, {
    runId: parsed.runId,
    limit: parsed.limit,
    concurrency: parsed.concurrency,
    pathway: parsed.pathway,
    taskId: parsed.taskId,
    dryRun: parsed.dryRun,
    stopFile,
    globals,
    checkoutRoot: checkout.checkoutRoot,
    prsRoot: resolve(knowledgeRoot, "sources/code_context/past_prs/data/prs"),
  }).pipe(Effect.ensuring(Effect.sync(() => {
    restoreKnowledgeRoot();
    store.close();
  })));
});

export function readStatus(store: KnowledgeStore, stateDir: string, runId: string): LibrarianStatus {
  const logPath = resolve(librarianRunDirectory(stateDir, runId), "run-log.jsonl");
  let passesLogged = 0;
  let passesFailed = 0;
  let tasksSplit = 0;
  const driftGates = { skipped: 0, clean: 0, released: 0, warned: 0 };
  const validationGates = { clean: 0, retried: 0, warned: 0 };
  let followUpsEnqueued = 0;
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
        if (entry.status === "split") {
          tasksSplit += 1;
          continue;
        }
        passesLogged += 1;
        if (entry.status === "failed") passesFailed += 1;
        if (entry.drift_gate === "skipped"
          || entry.drift_gate === "clean"
          || entry.drift_gate === "released"
          || entry.drift_gate === "warned") {
          driftGates[entry.drift_gate] += 1;
        }
        if (entry.validation_gate === "clean"
          || entry.validation_gate === "retried"
          || entry.validation_gate === "warned") {
          validationGates[entry.validation_gate] += 1;
        }
        if (Array.isArray(entry.follow_ups_enqueued)) {
          followUpsEnqueued += entry.follow_ups_enqueued.length;
        }
      } catch {
        malformedLogLines += 1;
      }
    }
  }
  const queue = Object.fromEntries(
    LIBRARIAN_PATHWAYS.map((pathway) => [pathway, { queued: 0, claimed: 0, done: 0 }]),
  ) as LibrarianStatus["queue"];
  for (const row of store.db.query<QueueCountRow, []>(`
    SELECT pathway,
      SUM(CASE WHEN started_at IS NULL AND done_at IS NULL THEN 1 ELSE 0 END) AS queued,
      SUM(CASE WHEN started_at IS NOT NULL AND done_at IS NULL THEN 1 ELSE 0 END) AS claimed,
      SUM(CASE WHEN done_at IS NOT NULL THEN 1 ELSE 0 END) AS done
    FROM index_task
    GROUP BY pathway
  `).all()) {
    if (row.pathway in queue) {
      queue[row.pathway] = { queued: row.queued, claimed: row.claimed, done: row.done };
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
    tasksSplit,
    driftGates,
    validationGates,
    followUpsEnqueued,
    malformedLogLines,
    queue,
    indexedTargets: indexed.targets,
    indexedEntities: indexed.entities,
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const printStatus = (status: LibrarianStatus): Effect.Effect<void> => {
  const queue = LIBRARIAN_PATHWAYS
    .map((pathway) => {
      const counts = status.queue[pathway];
      return `${pathway} ${counts.queued} queued/${counts.claimed} claimed/${counts.done} done`;
    })
    .join(", ");
  return Console.log(
    `kg2-librarian ${status.runId}: ${status.passesCompleted} completed, ${status.passesFailed} failed, `
      + `${status.tasksSplit} split, ${status.indexedTargets} targets indexed, `
      + `${status.indexedEntities} entities indexed, ${status.malformedLogLines} malformed log lines; `
      + `drift skipped/clean/released/warned ${status.driftGates.skipped}/${status.driftGates.clean}/${status.driftGates.released}/${status.driftGates.warned}, `
      + `validation clean/retried/warned ${status.validationGates.clean}/${status.validationGates.retried}/${status.validationGates.warned}, `
      + `${status.followUpsEnqueued} follow-ups enqueued; `
      + `queue: ${queue}`,
  );
};

const requiredStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string, LibrarianCliError> => {
  const value = args.get(name);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string | undefined, LibrarianCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalNonNegativeIntegerArg = (args: Map<string, string | true>, name: string): Effect.Effect<number | undefined, LibrarianCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return Effect.fail(cliError(`${name} requires a non-negative integer`));
  return Effect.succeed(Number(value));
};

const positiveIntegerArg = (args: Map<string, string | true>, name: string, fallback: number): Effect.Effect<number, LibrarianCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(fallback);
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return Effect.fail(cliError(`${name} requires a positive integer`));
  return Effect.succeed(Number(value));
};
