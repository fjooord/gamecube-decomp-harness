import type { KnowledgeStore } from "../storage/store.js";
import { formatLocator } from "../locator.js";
import {
  clearFtsTable,
  FTS_TABLE_BY_SOURCE,
  type FtsSource,
  type KnowledgeIndexDb,
} from "./db.js";
import { createPastPrsArchive, type PrArchive } from "./pr-archive.js";
import { knowledgePolicyText, stackPolicyQuarantined, steeringGateForGame } from "../stack-policy-filter.js";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

/** A full-text search query has no terms. */
export class FtsQueryError extends Data.TaggedError("FtsQueryError")<{ readonly message: string }> {}

// BuildFtsOptions stays a TypeScript type: it uses the imported type PrArchive.
export interface BuildFtsOptions {
  allWikiRevisions?: boolean | undefined;
  prArchive?: PrArchive | undefined;
  /** Game whose steering gate decides the relabel; defaults to the `games/<id>/knowledge` store path. */
  gameId?: string | undefined;
}

const DiscordRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  content: Schema.mutableKey(Schema.String)
})
type DiscordRow = typeof DiscordRow.Type

const WikiRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  content: Schema.mutableKey(Schema.String)
})
type WikiRow = typeof WikiRow.Type

const PullRequestRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  pr_ref: Schema.mutableKey(Schema.String),
  summary: Schema.mutableKey(Schema.String)
})
type PullRequestRow = typeof PullRequestRow.Type

const WorkerRunRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String)
})
type WorkerRunRow = typeof WorkerRunRow.Type

const SubmissionRow = Schema.Struct({
  worker_run_id: Schema.mutableKey(Schema.String),
  hypothesis: Schema.mutableKey(Schema.NullOr(Schema.String)),
  description: Schema.mutableKey(Schema.String)
})
type SubmissionRow = typeof SubmissionRow.Type

const RunNarrativeRow = Schema.Struct({
  worker_run_id: Schema.mutableKey(Schema.String),
  summary: Schema.mutableKey(Schema.String),
  notable_observations: Schema.mutableKey(Schema.String)
})
type RunNarrativeRow = typeof RunNarrativeRow.Type

const NotableObservation = Schema.Struct({
  observation: Schema.mutableKey(Schema.String),
  reusable_when: Schema.mutableKey(Schema.String)
})
type NotableObservation = typeof NotableObservation.Type

function narrativeSearchText(row: RunNarrativeRow): string {
  let observations: unknown;
  try {
    observations = JSON.parse(row.notable_observations);
  } catch {
    observations = [];
  }
  const observationText = Array.isArray(observations)
    ? observations.flatMap((value): string[] => {
      if (value === null || typeof value !== "object") return [];
      const observation = value as Partial<NotableObservation>;
      return [observation.observation, observation.reusable_when]
        .filter((text): text is string => typeof text === "string");
    })
    : [];
  return [row.summary, ...observationText].join("\n");
}

export function buildDiscordFts(store: KnowledgeStore, indexDb: KnowledgeIndexDb): number {
  clearFtsTable(indexDb.db, "discord");
  const rows = store.db.query<DiscordRow, []>("SELECT id, content FROM discord_message").all();
  const insert = indexDb.db.query("INSERT INTO discord_fts (id, content) VALUES (?, ?)");
  indexDb.db.transaction(() => {
    for (const row of rows) {
      insert.run(formatLocator({ kind: "discord", messageId: row.id }), row.content);
    }
  })();
  return rows.length;
}

export function buildWikiFts(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: BuildFtsOptions = {},
): number {
  clearFtsTable(indexDb.db, "wiki");
  const sql = options.allWikiRevisions
    ? "SELECT id, content FROM wiki_section"
    : `SELECT id, content FROM (
        SELECT id, content, ROW_NUMBER() OVER (
          PARTITION BY page, section
          ORDER BY ingested_at DESC, mirror_revision DESC
        ) AS revision_rank
        FROM wiki_section
      ) WHERE revision_rank = 1`;
  const rows = store.db.query<WikiRow, []>(sql).all();
  const insert = indexDb.db.query("INSERT INTO wiki_fts (id, content) VALUES (?, ?)");
  indexDb.db.transaction(() => {
    for (const row of rows) {
      insert.run(formatLocator({ kind: "wiki", sectionId: row.id }), row.content);
    }
  })();
  return rows.length;
}

/** `games/<id>/knowledge/...` store paths name their game. */
function gameIdFromStorePath(path: string | undefined): string | undefined {
  return path ? /[\\/]games[\\/]([^\\/]+)[\\/]knowledge[\\/]/.exec(path)?.[1] : undefined;
}

/**
 * Indexed PR and attempt history under the game's knowledge policies: a store
 * the stack-prune job marked (a stop_at_frame game) drops banned stack-frame
 * tactics, and a game whose steering gate is not off labels steering
 * recommendations as diagnostic probes. Others index verbatim.
 */
function historyText(store: KnowledgeStore, options: BuildFtsOptions = {}): (value: string) => string {
  const gameId = options.gameId ?? gameIdFromStorePath(store.path);
  return knowledgePolicyText({
    stackFramePolicy: store.path && stackPolicyQuarantined(store.path) ? "stop_at_frame" : "match_frame",
    steeringGate: gameId ? steeringGateForGame(gameId) : "off",
  });
}

export function buildPrFts(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: BuildFtsOptions = {},
): number {
  clearFtsTable(indexDb.db, "pr");
  const archive = options.prArchive ?? createPastPrsArchive();
  const rows = store.db
    .query<PullRequestRow, []>("SELECT id, pr_ref, summary FROM pull_request")
    .all();
  const insert = indexDb.db.query(
    "INSERT INTO pr_fts (id, title, body, discussion) VALUES (?, ?, ?, ?)",
  );
  const text = historyText(store, options);
  indexDb.db.transaction(() => {
    for (const row of rows) {
      const entry = archive.getPr(row.pr_ref) ?? archive.getPr(row.id);
      insert.run(
        formatLocator({ kind: "pr", pullRequestId: row.id }),
        entry?.title ?? row.pr_ref,
        text(entry?.body ?? row.summary),
        text(archive.getDiscussionBodies(row.pr_ref).join("\n\n")),
      );
    }
  })();
  return rows.length;
}

export function buildAttemptFts(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: BuildFtsOptions = {},
): number {
  clearFtsTable(indexDb.db, "attempt");
  const runs = store.db.query<WorkerRunRow, []>("SELECT id FROM worker_run").all();
  const submissions = store.db.query<SubmissionRow, []>(
    `SELECT worker_run_id, hypothesis, description
     FROM submission
     ORDER BY worker_run_id, seq`,
  ).all();
  const narratives = store.db.query<RunNarrativeRow, []>(
    "SELECT worker_run_id, summary, notable_observations FROM run_narrative",
  ).all();
  const searchTextByRun = new Map<string, string[]>();
  for (const submission of submissions) {
    const searchText = searchTextByRun.get(submission.worker_run_id) ?? [];
    searchText.push(
      submission.hypothesis === null
        ? submission.description
        : `${submission.hypothesis}\n${submission.description}`,
    );
    searchTextByRun.set(submission.worker_run_id, searchText);
  }
  for (const narrative of narratives) {
    const searchText = searchTextByRun.get(narrative.worker_run_id) ?? [];
    searchText.push(narrativeSearchText(narrative));
    searchTextByRun.set(narrative.worker_run_id, searchText);
  }
  const insert = indexDb.db.query(
    "INSERT INTO attempt_fts (id, hypotheses, transcript) VALUES (?, ?, ?)",
  );
  const text = historyText(store, options);
  indexDb.db.transaction(() => {
    for (const run of runs) {
      // Transcript indexing is deferred until run-state artifacts are part of knowledge-v2.
      insert.run(
        formatLocator({ kind: "attempt", runId: run.id }),
        text((searchTextByRun.get(run.id) ?? []).join("\n\n")),
        "",
      );
    }
  })();
  return runs.length;
}

export function buildAllFts(
  store: KnowledgeStore,
  indexDb: KnowledgeIndexDb,
  options: BuildFtsOptions = {},
): Record<FtsSource, number> {
  return {
    discord: buildDiscordFts(store, indexDb),
    wiki: buildWikiFts(store, indexDb, options),
    pr: buildPrFts(store, indexDb, options),
    attempt: buildAttemptFts(store, indexDb, options),
  };
}

export const FtsHit = Schema.Struct({
  locator: Schema.mutableKey(Schema.String),
  snippet: Schema.mutableKey(Schema.String),
  rank: Schema.mutableKey(Schema.Number)
})
export type FtsHit = typeof FtsHit.Type

const FtsHitRow = Schema.Struct({
  locator: Schema.mutableKey(Schema.String),
  snippet: Schema.mutableKey(Schema.String),
  rank: Schema.mutableKey(Schema.Number)
})
type FtsHitRow = typeof FtsHitRow.Type

export function searchFts(
  indexDb: KnowledgeIndexDb,
  source: FtsSource,
  query: string,
  filters: { limit?: number } = {},
): FtsHit[] {
  return runSync(searchFtsEffect(indexDb, source, query, filters));
}

export const searchFtsEffect = (
  indexDb: KnowledgeIndexDb,
  source: FtsSource,
  query: string,
  filters: { limit?: number } = {},
): Effect.Effect<FtsHit[], FtsQueryError | Rejected> =>
  Effect.suspend((): Effect.Effect<FtsHit[], FtsQueryError | Rejected> => {
    const terms = query.split(/\s+/u).filter(Boolean);
    if (terms.length === 0) return Effect.fail(new FtsQueryError({ message: "empty FTS search query" }));
    const match = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
    const table = FTS_TABLE_BY_SOURCE[source];
    return fromSync(() => indexDb.db.query<FtsHitRow, [string, number]>(
      `SELECT id AS locator, snippet(${table}, -1, '[', ']', '…', 12) AS snippet, rank
     FROM ${table}
     WHERE ${table} MATCH ?
     ORDER BY rank
     LIMIT ?`,
    ).all(match, filters.limit ?? 20));
  });
