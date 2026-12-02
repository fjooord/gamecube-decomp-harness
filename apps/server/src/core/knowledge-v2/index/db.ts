import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { gameKnowledgeRootEffect, knowledgeIndexPath } from "../../knowledge/paths.js";
import { configureConnection } from "../storage/ddl.js";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { type Config, Effect, Schema } from "effect"

export const KNOWLEDGE_INDEX_DB_FILENAME = "knowledge-index.sqlite";

export interface KnowledgeIndexDb {
  db: Database;
  path: string;
  close(): void;
}

export const OpenKnowledgeIndexDbOptions = Schema.Union([Schema.Struct({ knowledgeRoot: Schema.mutableKey(Schema.String), gameId: Schema.mutableKey(Schema.optionalKey(Schema.Never)) }), Schema.Struct({ gameId: Schema.mutableKey(Schema.String), knowledgeRoot: Schema.mutableKey(Schema.optionalKey(Schema.Never)) })])
export type OpenKnowledgeIndexDbOptions = typeof OpenKnowledgeIndexDbOptions.Type

export const FtsSource = Schema.Literals(["discord", "wiki", "pr", "attempt"])
export type FtsSource = typeof FtsSource.Type

export const FTS_TABLE_BY_SOURCE: Record<FtsSource, string> = {
  discord: "discord_fts",
  wiki: "wiki_fts",
  pr: "pr_fts",
  attempt: "attempt_fts",
};

export function openKnowledgeIndexDb(options: OpenKnowledgeIndexDbOptions): KnowledgeIndexDb {
  return runSync(openKnowledgeIndexDbEffect(options));
}

/** Opens (and creates) the index database and its tables. A failure closes the connection. */
export const openKnowledgeIndexDbEffect = (
  options: OpenKnowledgeIndexDbOptions,
): Effect.Effect<KnowledgeIndexDb, Config.ConfigError | Rejected> =>
  Effect.gen(function* () {
    const root = "knowledgeRoot" in options && options.knowledgeRoot !== undefined
      ? options.knowledgeRoot
      : yield* gameKnowledgeRootEffect(options.gameId);
    const dbPath = knowledgeIndexPath(root);
    const db = yield* fromSync(() => {
      mkdirSync(dirname(dbPath), { recursive: true });
      return new Database(dbPath);
    });
    return yield* fromSync((): KnowledgeIndexDb => {
      configureConnection(db);
      ensureKnowledgeIndexSchema(db);
      return {
        db,
        path: dbPath,
        close() {
          db.close();
        },
      };
    }).pipe(Effect.onError(() => Effect.sync(() => db.close())));
  });

export function ensureKnowledgeIndexSchema(db: Database): void {
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS discord_fts USING fts5(id UNINDEXED, content)");
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(id UNINDEXED, content)");
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS pr_fts USING fts5(id UNINDEXED, title, body, discussion)");
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS attempt_fts USING fts5(id UNINDEXED, hypotheses, transcript)");
  db.run(`CREATE TABLE IF NOT EXISTS embedding_chunk (
    kind TEXT NOT NULL,
    locator TEXT NOT NULL,
    chunk_seq INTEGER NOT NULL,
    text TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (kind, locator, chunk_seq, model)
  )`);
  db.run("CREATE INDEX IF NOT EXISTS embedding_chunk_kind_model ON embedding_chunk(kind, model)");
}

export function clearFtsTable(db: Database, source: FtsSource): void {
  db.run(`DELETE FROM ${FTS_TABLE_BY_SOURCE[source]}`);
}

export function clearEmbeddingChunks(db: Database, kind?: "discord" | "wiki" | "pr"): void {
  if (kind === undefined) {
    db.run("DELETE FROM embedding_chunk");
    return;
  }
  db.run("DELETE FROM embedding_chunk WHERE kind = ?", [kind]);
}
