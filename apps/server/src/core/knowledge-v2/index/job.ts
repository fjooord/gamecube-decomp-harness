import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gameKnowledgeRootEffect } from "../../knowledge/paths.js";
import { configuredSourcePathEffect, loadGameSourcesEffect } from "../ingest/source-config.js";
import { openKnowledgeStoreEffect, type KnowledgeStore } from "../storage/store.js";
import {
  openKnowledgeIndexDbEffect,
  type FtsSource,
  type KnowledgeIndexDb,
} from "./db.js";
import { buildEmbeddingIndexEffect } from "./embeddings/indexer.js";
import { createOpenAiEmbeddingProviderEffect, type EmbeddingProvider } from "./embeddings/provider.js";
import { createEmptyPrArchive, createPastPrsArchive, type PrArchive } from "./pr-archive.js";
import {
  buildFtsSources,
  rebuildSearchIndexesEffect,
  type RebuildSearchIndexesResult,
} from "./rebuild.js";
import { runPromise } from "@server/core/shared/run";
import { Config, Console, Data, Effect, Option } from "effect";

const FTS_SOURCES = ["discord", "wiki", "pr", "attempt"] as const;

/** A kg2-index argument is invalid, or the run would touch the default knowledge root under a test runner. */
export class KnowledgeIndexJobError extends Data.TaggedError("KnowledgeIndexJobError")<{ readonly message: string }> {}

const jobError = (message: string) => new KnowledgeIndexJobError({ message });

const isUnderTestRunner = Effect.gen(function* () {
  const nodeEnv = yield* Config.option(Config.String("NODE_ENV"));
  const bunTest = yield* Config.option(Config.String("BUN_TEST"));
  return Option.contains(nodeEnv, "test") || Option.isSome(bunTest);
});

export function kg2Index(
  globals: GlobalArgs,
  args: Map<string, string | true>,
): Promise<void> {
  return runPromise(kg2IndexEffect(globals, args));
}

export const kg2IndexEffect = (
  globals: GlobalArgs,
  args: Map<string, string | true>,
) => Effect.gen(function* () {
  const source = yield* sourceArg(args);
  const sources: FtsSource[] | undefined = source === undefined ? undefined : [source];
  const explicitFts = args.get("--fts") === true;
  const explicitEmbeddings = args.get("--embeddings") === true;
  const all = args.get("--all") === true || (!explicitFts && !explicitEmbeddings);
  const fts = all || explicitFts;
  const embeddings = (all || explicitEmbeddings) && args.get("--no-embeddings") !== true;
  const allWikiRevisions = args.get("--all-wiki-revisions") === true;
  const rebuild = args.get("--rebuild") === true;
  const knowledgeRoot = yield* optionalStringArg(args, "--knowledge-root");
  const embeddingModel = yield* optionalStringArg(args, "--embedding-model");
  const gameId = globals.gameId ?? "melee";
  const gameRoot = dirname(resolve(knowledgeRoot ?? (yield* gameKnowledgeRootEffect(gameId))));
  const prSource = existsSync(resolve(gameRoot, "game.json"))
    ? (yield* loadGameSourcesEffect(gameRoot, gameId)).find(source => source.identity.kind === "pr" && source.configuration.enabled)
    : undefined;
  const prArchive = prSource
    ? createPastPrsArchive(yield* configuredSourcePathEffect(gameRoot, prSource, "capture_root"), prSource.identity.upstream)
    : createEmptyPrArchive();

  if (knowledgeRoot === undefined && (yield* isUnderTestRunner)) {
    return yield* jobError("kg2-index refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>");
  }

  const store = yield* (knowledgeRoot === undefined
    ? openKnowledgeStoreEffect({ gameId })
    : openKnowledgeStoreEffect({ knowledgeRoot }));
  yield* Effect.gen(function* () {
    const indexDb = yield* (knowledgeRoot === undefined
      ? openKnowledgeIndexDbEffect({ gameId })
      : openKnowledgeIndexDbEffect({ knowledgeRoot }));
    yield* Effect.gen(function* () {
      const provider = embeddings
        ? yield* createOpenAiEmbeddingProviderEffect(embeddingModel === undefined ? {} : { model: embeddingModel })
        : undefined;
      const options = { fts, embeddings, sources, allWikiRevisions, provider, prArchive, gameId };
      const result: RebuildSearchIndexesResult = rebuild
        ? yield* rebuildSearchIndexesEffect(store, indexDb, options)
        : yield* buildIndexesIncrementally(store, indexDb, options);
      yield* Console.log(JSON.stringify(result));
    }).pipe(Effect.ensuring(Effect.sync(() => indexDb.close())));
  }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
});

// BuildIndexesOptions stays a TypeScript type: it uses the imported type PrArchive.
interface BuildIndexesOptions {
  prArchive: PrArchive;
  fts: boolean;
  embeddings: boolean;
  sources?: FtsSource[] | undefined;
  allWikiRevisions: boolean;
  provider?: EmbeddingProvider | undefined;
  gameId?: string | undefined;
}

const buildIndexesIncrementally = (
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: BuildIndexesOptions,
) => Effect.gen(function* () {
  const sources = options.sources ?? [...FTS_SOURCES];
  const prArchive = options.prArchive;
  const result: RebuildSearchIndexesResult = {};

  if (options.fts) {
    result.fts = yield* buildFtsSources(store, indexDb, sources, { allWikiRevisions: options.allWikiRevisions, prArchive, gameId: options.gameId });
  }

  if (options.embeddings) {
    if (options.provider === undefined) {
      return yield* jobError("An embedding provider is required to build embedding indexes");
    }
    result.embeddings = yield* buildEmbeddingIndexEffect(store, indexDb, options.provider, {
      kinds: sources.filter((source) => source !== "attempt"),
      allWikiRevisions: options.allWikiRevisions,
      prArchive,
    });
  }

  return result;
});

const isFtsSource = (value: string): value is FtsSource => (FTS_SOURCES as readonly string[]).includes(value);

const sourceArg = (args: Map<string, string | true>) => Effect.gen(function* () {
  const source = yield* optionalStringArg(args, "--source");
  if (source === undefined) return undefined;
  if (!isFtsSource(source)) {
    return yield* jobError(`--source must be one of: ${FTS_SOURCES.join("|")}`);
  }
  return source;
});

const optionalStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string | undefined, KnowledgeIndexJobError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.length === 0) {
    return Effect.fail(jobError(`${name} requires a value`));
  }
  return Effect.succeed(value);
};

