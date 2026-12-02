import { createHash } from "node:crypto";
import type { KnowledgeStore } from "../../storage/store.js";
import { clearEmbeddingChunks, type KnowledgeIndexDb } from "../db.js";
import {
  chunkWithCounts,
  isEmbeddableText,
  type EmbeddingChunk,
  type EmbeddingKind,
  type PrDiscussionSource,
} from "./chunker.js";
import type { EmbeddingProvider } from "./provider.js";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

// BuildEmbeddingIndexOptions stays a TypeScript type: it uses the imported type EmbeddingKind.
export interface BuildEmbeddingIndexOptions {
  kinds?: EmbeddingKind[] | undefined;
  allWikiRevisions?: boolean | undefined;
  prArchive?: PrDiscussionSource | undefined;
  rebuild?: boolean | undefined;
}

export const BuildEmbeddingIndexResult = Schema.Struct({
  embedded: Schema.mutableKey(Schema.Number),
  skipped: Schema.mutableKey(Schema.Number),
  skippedEmpty: Schema.mutableKey(Schema.Number),
  byKind: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Struct({ embedded: Schema.mutableKey(Schema.Number), skipped: Schema.mutableKey(Schema.Number), skippedEmpty: Schema.mutableKey(Schema.Number) }))))
})
export type BuildEmbeddingIndexResult = typeof BuildEmbeddingIndexResult.Type

export const VectorHit = Schema.Struct({
  locator: Schema.mutableKey(Schema.String),
  score: Schema.mutableKey(Schema.Number),
  text: Schema.mutableKey(Schema.String)
})
export type VectorHit = typeof VectorHit.Type

const EMPTY_PR_ARCHIVE: PrDiscussionSource = {
  getPr: () => undefined,
  getDiscussionBodies: () => [],
};

// PendingChunk stays a TypeScript type: it uses the imported type EmbeddingChunk.
interface PendingChunk {
  chunk: EmbeddingChunk;
  textHash: string;
}

/** The embedding provider broke its contract, or a query cannot be embedded. */
export class EmbeddingIndexError extends Data.TaggedError("EmbeddingIndexError")<{ readonly message: string }> {}

export function buildEmbeddingIndex(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  provider: EmbeddingProvider,
  options: BuildEmbeddingIndexOptions = {},
): Promise<BuildEmbeddingIndexResult> {
  return runPromise(buildEmbeddingIndexEffect(store, indexDb, provider, options));
}

const kindCounts = (result: BuildEmbeddingIndexResult, kind: EmbeddingKind) =>
  (result.byKind[kind] ??= { embedded: 0, skipped: 0, skippedEmpty: 0 });

export const buildEmbeddingIndexEffect = (
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  provider: EmbeddingProvider,
  options: BuildEmbeddingIndexOptions = {},
): Effect.Effect<BuildEmbeddingIndexResult, EmbeddingIndexError | Rejected> => Effect.gen(function* () {
  const kinds = options.kinds ?? ["discord", "wiki", "pr"];
  const result: BuildEmbeddingIndexResult = { embedded: 0, skipped: 0, skippedEmpty: 0, byKind: {} };
  const pending = yield* fromSync(() => {
    const collected: PendingChunk[] = [];
    for (const kind of kinds) {
      const counts = kindCounts(result, kind);
      if (options.rebuild) clearEmbeddingChunks(indexDb.db, kind);

      const { chunks, skippedEmpty } = chunksForKind(store, kind, options);
      result.skippedEmpty += skippedEmpty;
      counts.skippedEmpty += skippedEmpty;
      for (const chunk of chunks) {
        const textHash = createHash("sha256").update(chunk.text).digest("hex");
        const existing = indexDb.db.query(`SELECT text_hash FROM embedding_chunk
        WHERE kind = ? AND locator = ? AND chunk_seq = ? AND model = ?`)
          .get(chunk.kind, chunk.locator, chunk.chunkSeq, provider.model) as { text_hash: string } | null;
        if (existing?.text_hash === textHash) {
          result.skipped += 1;
          counts.skipped += 1;
        } else {
          collected.push({ chunk, textHash });
        }
      }
    }
    return collected;
  });

  const embeddablePending = pending.filter(({ chunk }) => {
    if (isEmbeddableText(chunk.text)) return true;
    result.skippedEmpty += 1;
    kindCounts(result, chunk.kind).skippedEmpty += 1;
    return false;
  });

  if (embeddablePending.length === 0) return result;

  const vectors = yield* fromPromise(() => provider.embed(embeddablePending.map(({ chunk }) => chunk.text)));
  if (vectors.length !== embeddablePending.length) {
    return yield* new EmbeddingIndexError({ message: `Embedding provider returned ${vectors.length} vectors for ${embeddablePending.length} texts` });
  }
  const rows = embeddablePending.flatMap((entry, index) => {
    const vector = vectors[index];
    return vector === undefined ? [] : [{ ...entry, vector }];
  });

  // Kept sync: bun's db.transaction must run the body synchronously in one deferred transaction.
  yield* fromSync(() => {
    const insert = indexDb.db.query(`INSERT OR REPLACE INTO embedding_chunk
    (kind, locator, chunk_seq, text, text_hash, model, dim, vector)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    indexDb.db.transaction(() => {
      for (const { chunk, textHash, vector } of rows) {
        insert.run(
          chunk.kind,
          chunk.locator,
          chunk.chunkSeq,
          chunk.text,
          textHash,
          provider.model,
          vector.length,
          float32ToLittleEndianBuffer(vector),
        );
        result.embedded += 1;
        kindCounts(result, chunk.kind).embedded += 1;
      }
    })();
  });

  // Stale locators remain until a rebuild. Incremental indexing only replaces current chunks.
  return result;
});

export function embedQuery(provider: EmbeddingProvider, text: string): Promise<Float32Array> {
  return runPromise(embedQueryEffect(provider, text));
}

export const embedQueryEffect = (
  provider: EmbeddingProvider,
  text: string,
): Effect.Effect<Float32Array, EmbeddingIndexError | Rejected> => Effect.gen(function* () {
  if (!isEmbeddableText(text)) return yield* new EmbeddingIndexError({ message: "Embedding query text must not be empty" });
  const vectors = yield* fromPromise(() => provider.embed([text]));
  const [vector] = vectors;
  if (vectors.length !== 1 || vector === undefined) {
    return yield* new EmbeddingIndexError({ message: `Embedding provider returned ${vectors.length} query vectors` });
  }
  return vector;
});

export function searchVector(
  indexDb: KnowledgeIndexDb,
  source: EmbeddingKind,
  queryText: string,
  topK: number,
  provider: EmbeddingProvider,
): Promise<VectorHit[]> {
  return runPromise(searchVectorEffect(indexDb, source, queryText, topK, provider));
}

export const searchVectorEffect = (
  indexDb: KnowledgeIndexDb,
  source: EmbeddingKind,
  queryText: string,
  topK: number,
  provider: EmbeddingProvider,
): Effect.Effect<VectorHit[], EmbeddingIndexError | Rejected> => Effect.gen(function* () {
  if (topK <= 0) return [];
  const query = yield* embedQueryEffect(provider, queryText);
  const queryNorm = vectorNorm(query);
  if (queryNorm === 0) return [];

  const rows = yield* fromSync(() => indexDb.db.query(`SELECT locator, text, dim, vector FROM embedding_chunk
    WHERE kind = ? AND model = ?`).all(source, provider.model) as Array<{
      locator: string;
      text: string;
      dim: number;
      vector: Uint8Array;
    }>);

  const hits: VectorHit[] = [];
  for (const row of rows) {
    if (row.dim !== query.length || row.vector.byteLength !== row.dim * 4) continue;
    const vector = littleEndianBufferToFloat32(row.vector, row.dim);
    const norm = vectorNorm(vector);
    if (norm === 0) continue;
    let dot = 0;
    query.forEach((value, index) => {
      dot += value * (vector[index] ?? 0);
    });
    hits.push({ locator: row.locator, score: dot / (queryNorm * norm), text: row.text });
  }

  hits.sort((left, right) => right.score - left.score || left.locator.localeCompare(right.locator));
  return hits.slice(0, topK);
});

function chunksForKind(
  store: KnowledgeStore,
  kind: EmbeddingKind,
  options: BuildEmbeddingIndexOptions,
): { chunks: EmbeddingChunk[]; skippedEmpty: number } {
  return chunkWithCounts(store, kind, {
    allWikiRevisions: options.allWikiRevisions,
    prArchive: options.prArchive ?? EMPTY_PR_ARCHIVE,
  });
}

function float32ToLittleEndianBuffer(vector: Float32Array): Buffer {
  const buffer = Buffer.allocUnsafe(vector.length * 4);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  vector.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return buffer;
}

function littleEndianBufferToFloat32(bytes: Uint8Array, dim: number): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(dim);
  for (let index = 0; index < dim; index += 1) vector[index] = view.getFloat32(index * 4, true);
  return vector;
}

function vectorNorm(vector: Float32Array): number {
  let squared = 0;
  for (const value of vector) squared += value * value;
  return Math.sqrt(squared);
}
