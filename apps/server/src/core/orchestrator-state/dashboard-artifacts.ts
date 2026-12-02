import { randomUUID } from "node:crypto";
import { immediateTransactionEffect, type StateStore } from "./storage/store.js";
import { Effect, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";

export const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
export type JsonObject = typeof JsonObject.Type

export const DashboardArtifactRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  gameId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  artifactType: Schema.mutableKey(Schema.String),
  artifactKey: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  sourceLabel: Schema.mutableKey(Schema.NullOr(Schema.String)),
  payload: Schema.mutableKey(JsonObject),
  createdAt: Schema.mutableKey(Schema.String)
})
export type DashboardArtifactRecord = typeof DashboardArtifactRecord.Type

export const DashboardArtifactInput = Schema.Struct({
  runId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  gameId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  artifactType: Schema.mutableKey(Schema.String),
  artifactKey: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  sourceLabel: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  payload: Schema.mutableKey(JsonObject),
  createdAt: Schema.mutableKey(Schema.optional(Schema.String))
})
export type DashboardArtifactInput = typeof DashboardArtifactInput.Type

export const DashboardArtifactSelector = Schema.Struct({
  runId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  gameId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  artifactType: Schema.mutableKey(Schema.String),
  artifactKey: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
export type DashboardArtifactSelector = typeof DashboardArtifactSelector.Type

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function parsePayload(value: unknown): JsonObject {
  if (value && typeof value === "object") return asObject(value);
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return asObject(JSON.parse(value));
  } catch {
    return {};
  }
}

function rowToRecord(row: Record<string, unknown>): DashboardArtifactRecord {
  return {
    id: String(row.id ?? ""),
    runId: typeof row.run_id === "string" && row.run_id ? row.run_id : null,
    gameId: typeof row.game_id === "string" && row.game_id ? row.game_id : null,
    artifactType: String(row.artifact_type ?? ""),
    artifactKey: String(row.artifact_key ?? ""),
    sourcePath: typeof row.source_path === "string" && row.source_path ? row.source_path : null,
    sourceLabel: typeof row.source_label === "string" && row.source_label ? row.source_label : null,
    payload: parsePayload(row.payload_json),
    createdAt: String(row.created_at ?? ""),
  };
}

function selectorWhere(selector: DashboardArtifactSelector): { clauses: string[]; values: Array<string | null> } {
  const clauses = ["artifact_type = ?"];
  const values: Array<string | null> = [selector.artifactType];
  if (selector.artifactKey) {
    clauses.push("artifact_key = ?");
    values.push(selector.artifactKey);
  }
  if (selector.runId !== undefined) {
    clauses.push(selector.runId ? "run_id = ?" : "run_id IS NULL");
    if (selector.runId) values.push(selector.runId);
  }
  if (selector.gameId !== undefined) {
    clauses.push(selector.gameId ? "game_id = ?" : "game_id IS NULL");
    if (selector.gameId) values.push(selector.gameId);
  }
  return { clauses, values };
}

export const recordDashboardArtifactEffect = (store: StateStore, input: DashboardArtifactInput): Effect.Effect<DashboardArtifactRecord, Rejected> =>
  Effect.gen(function* () {
    const record: DashboardArtifactRecord = {
      id: randomUUID(),
      runId: input.runId ?? null,
      gameId: input.gameId ?? null,
      artifactType: input.artifactType,
      artifactKey: input.artifactKey,
      sourcePath: input.sourcePath ?? null,
      sourceLabel: input.sourceLabel ?? null,
      payload: input.payload,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    yield* immediateTransactionEffect(store.db, fromSync(() => {
      store.db
        .query(
          `
            INSERT INTO dashboard_artifacts (
              id, run_id, game_id, artifact_type, artifact_key,
              source_path, source_label, payload_json, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          record.id,
          record.runId,
          record.gameId,
          record.artifactType,
          record.artifactKey,
          record.sourcePath,
          record.sourceLabel,
          JSON.stringify(record.payload),
          record.createdAt,
        );
    }));
    return record;
  });

export function recordDashboardArtifact(store: StateStore, input: DashboardArtifactInput): DashboardArtifactRecord {
  return runSync(recordDashboardArtifactEffect(store, input));
}

export function latestDashboardArtifact(store: StateStore, selector: DashboardArtifactSelector): DashboardArtifactRecord | null {
  const { clauses, values } = selectorWhere(selector);
  const row = store.db
    .query(
      `
        SELECT *
        FROM dashboard_artifacts
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `,
    )
    .get(...values) as Record<string, unknown> | undefined;
  return row ? rowToRecord(row) : null;
}

export function latestDashboardArtifactPayload(store: StateStore, selector: DashboardArtifactSelector): JsonObject {
  return latestDashboardArtifact(store, selector)?.payload ?? {};
}

export function dashboardArtifactPayloads(store: StateStore, selector: DashboardArtifactSelector): JsonObject[] {
  const { clauses, values } = selectorWhere(selector);
  return (
    store.db
      .query(
        `
          SELECT *
          FROM dashboard_artifacts
          WHERE ${clauses.join(" AND ")}
          ORDER BY created_at ASC, id ASC
        `,
      )
      .all(...values) as Record<string, unknown>[]
  ).map((row) => rowToRecord(row).payload);
}
