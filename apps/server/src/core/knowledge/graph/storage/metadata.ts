import type { KnowledgeGraphStore } from "./store.js";
import { Schema } from "effect"

export const ReportProvenance = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  mtimeMs: Schema.mutableKey(Schema.Number),
  sha256: Schema.mutableKey(Schema.String),
  revision: Schema.mutableKey(Schema.NullOr(Schema.String)),
  matchedCodePercent: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type ReportProvenance = typeof ReportProvenance.Type

const REPORT_PROVENANCE_KEY = "board_report_provenance";

export function writeReportProvenance(store: KnowledgeGraphStore, provenance: ReportProvenance): void {
  store.db.query(`
    INSERT INTO knowledge_graph_metadata (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(REPORT_PROVENANCE_KEY, JSON.stringify(provenance), new Date().toISOString());
}

export function readReportProvenance(store: KnowledgeGraphStore): ReportProvenance | null {
  const row = store.db.query("SELECT value_json FROM knowledge_graph_metadata WHERE key = ?")
    .get(REPORT_PROVENANCE_KEY) as { value_json: string } | null;
  if (!row) return null;
  return JSON.parse(row.value_json) as ReportProvenance;
}
