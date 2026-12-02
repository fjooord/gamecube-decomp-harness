import type { KnowledgeStore } from "../storage/store.js";
import type { FtsSource, KnowledgeIndexDb } from "./db.js";
import {
  buildAttemptFts,
  buildDiscordFts,
  buildPrFts,
  buildWikiFts,
} from "./fts.js";
import { createPastPrsArchive, type PrArchive } from "./pr-archive.js";
import type { EmbeddingKind } from "./embeddings/chunker.js";
import {
  buildEmbeddingIndexEffect,
  type BuildEmbeddingIndexResult,
  type EmbeddingIndexError,
} from "./embeddings/indexer.js";
import { fromSync, type Rejected, runPromise } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import type { EmbeddingProvider } from "./embeddings/provider.js";

const ALL_FTS_SOURCES: readonly FtsSource[] = ["discord", "wiki", "pr", "attempt"];

// RebuildSearchIndexesOptions stays a TypeScript type: it uses the imported type FtsSource.
export interface RebuildSearchIndexesOptions {
  fts?: boolean | undefined;
  embeddings?: boolean | undefined;
  sources?: FtsSource[] | undefined;
  allWikiRevisions?: boolean | undefined;
  prArchive?: PrArchive | undefined;
  provider?: EmbeddingProvider | undefined;
  /** Game whose knowledge policies apply to indexed history. */
  gameId?: string | undefined;
}

// RebuildSearchIndexesResult stays a TypeScript type: it uses the generic type `Partial<Record<FtsSource, number>>`.
export interface RebuildSearchIndexesResult {
  fts?: Partial<Record<FtsSource, number>>;
  embeddings?: BuildEmbeddingIndexResult;
}

/** A rebuild asked for embeddings without a provider. */
export class SearchIndexOptionsError extends Data.TaggedError("SearchIndexOptionsError")<{ readonly message: string }> {}

export function rebuildSearchIndexes(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: RebuildSearchIndexesOptions = {},
): Promise<RebuildSearchIndexesResult> {
  return runPromise(rebuildSearchIndexesEffect(store, indexDb, options));
}

/** Builds the FTS tables of the given sources; each builder owns its own transaction. */
export const buildFtsSources = (
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  sources: readonly FtsSource[],
  options: { allWikiRevisions?: boolean | undefined; prArchive: PrArchive; gameId?: string | undefined },
): Effect.Effect<Partial<Record<FtsSource, number>>, Rejected> => fromSync(() => {
  const counts: Partial<Record<FtsSource, number>> = {};
  for (const source of sources) {
    switch (source) {
      case "discord":
        counts.discord = buildDiscordFts(store, indexDb);
        break;
      case "wiki":
        counts.wiki = buildWikiFts(store, indexDb, {
          allWikiRevisions: options.allWikiRevisions,
        });
        break;
      case "pr":
        counts.pr = buildPrFts(store, indexDb, { prArchive: options.prArchive, gameId: options.gameId });
        break;
      case "attempt":
        counts.attempt = buildAttemptFts(store, indexDb, { gameId: options.gameId });
        break;
    }
  }
  return counts;
});

export const rebuildSearchIndexesEffect = (
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: RebuildSearchIndexesOptions = {},
): Effect.Effect<RebuildSearchIndexesResult, SearchIndexOptionsError | EmbeddingIndexError | Rejected> => Effect.gen(function* () {
  const rebuildFts = options.fts ?? true;
  const rebuildEmbeddings = options.embeddings ?? true;
  const provider = options.provider;
  if (rebuildEmbeddings && provider === undefined) {
    return yield* new SearchIndexOptionsError({ message: "An embedding provider is required to rebuild embedding indexes" });
  }

  const sources = options.sources ?? [...ALL_FTS_SOURCES];
  const prArchive = options.prArchive ?? (yield* fromSync(() => createPastPrsArchive()));
  const result: RebuildSearchIndexesResult = {};

  if (rebuildFts) {
    result.fts = yield* buildFtsSources(store, indexDb, sources, { allWikiRevisions: options.allWikiRevisions, prArchive, gameId: options.gameId });
  }

  if (rebuildEmbeddings && provider !== undefined) {
    const kinds = sources.filter((source): source is EmbeddingKind => source !== "attempt");
    result.embeddings = yield* buildEmbeddingIndexEffect(store, indexDb, provider, {
      kinds,
      allWikiRevisions: options.allWikiRevisions,
      prArchive,
      rebuild: true,
    });
  }

  return result;
});
