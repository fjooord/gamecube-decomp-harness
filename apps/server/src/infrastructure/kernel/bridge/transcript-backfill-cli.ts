import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { resolveGame } from "@server/core/game-registry";

import { Console, Data, Effect } from "effect";
import { fromPromise, runPromise, runSync } from "@server/core/shared/run";
import { getDefaultMeleeKernelRuntime } from "./runtime.js";
import { runMeleeTranscriptBackfillEffect } from "./transcript-backfill.js";

/** The command line is wrong, or the kernel runtime is unavailable. */
export class TranscriptBackfillCliError extends Data.TaggedError("TranscriptBackfillCliError")<{
  readonly message: string;
}> {}

const usageError = () =>
  new TranscriptBackfillCliError({
    message: [
      "Usage: bun transcript-backfill-cli.ts [--root <dir> ...] [--batch-size N] [--dry-run]",
      "With no --root, scans <stateDir>/runs, <repoRoot>/.pi-sessions, and the default game checkout's .pi-sessions when those directories exist.",
    ].join("\n"),
  });

export function resolveDefaultTranscriptBackfillRoots(options: {
  orchestratorRoot?: string;
  pathExists?: (path: string) => boolean;
  resolveGamePaths?: (orchestratorRoot: string) => { stateDir: string; repoRoot: string };
} = {}): string[] {
  const orchestratorRoot = resolve(options.orchestratorRoot ?? resolve(import.meta.dir, "../../../../../.."));
  const game = options.resolveGamePaths?.(orchestratorRoot)
    ?? resolveGame({ orchestratorRoot, useDefaultGame: true });
  const pathExists = options.pathExists ?? existsSync;
  return [
    resolve(game.stateDir, "runs"),
    resolve(orchestratorRoot, ".pi-sessions"),
    resolve(game.repoRoot, ".pi-sessions"),
  ].filter(pathExists);
}

export interface TranscriptBackfillArgs {
  roots: string[];
  batchSize?: number;
  dryRun: boolean;
}

const parseArgsEffect = Effect.fn("parseArgs")(function* (argv: string[], defaultRoots: string[]) {
  const roots: string[] = [];
  let batchSize: number | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      const root = argv[++i];
      if (!root) return yield* usageError();
      roots.push(root);
    } else if (arg === "--batch-size") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value <= 0) return yield* usageError();
      batchSize = value;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      return yield* usageError();
    }
  }
  const args: TranscriptBackfillArgs = {
    roots: roots.length > 0 ? roots : defaultRoots,
    ...(batchSize === undefined ? {} : { batchSize }),
    dryRun,
  };
  return args;
});

export function parseArgs(argv: string[], defaultRoots = resolveDefaultTranscriptBackfillRoots()): TranscriptBackfillArgs {
  return runSync(parseArgsEffect(argv, defaultRoots));
}

const main = Effect.gen(function* () {
  const args = yield* parseArgsEffect(process.argv.slice(2), resolveDefaultTranscriptBackfillRoots());
  const runtime = yield* fromPromise(() => getDefaultMeleeKernelRuntime());
  if (!runtime) return yield* new TranscriptBackfillCliError({ message: "Melee kernel runtime is unavailable" });
  yield* runMeleeTranscriptBackfillEffect({ db: runtime.db, ...args }).pipe(
    Effect.flatMap((summary) => Console.log(JSON.stringify(summary, null, 2))),
    Effect.ensuring(fromPromise(() => runtime.close()).pipe(Effect.orDie)),
  );
});

if (import.meta.main) {
  runPromise(main).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
