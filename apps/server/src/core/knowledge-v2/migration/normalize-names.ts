/** Guarded maintenance of naming format. Semantic explanations stay in rationale. */
import { writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { inferredNameProblem } from "../naming.js";
import { immediateTransactionEffect } from "../storage/transaction.js";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const NameCleanupItem = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  expected: Schema.mutableKey(Schema.Struct({ value: Schema.mutableKey(Schema.String), rationale: Schema.mutableKey(Schema.String), updatedAt: Schema.mutableKey(Schema.String), confidence: Schema.mutableKey(Schema.Number) })),
  action: Schema.mutableKey(Schema.Literals(["write", "clear"])),
  value: Schema.mutableKey(Schema.String),
  reason: Schema.mutableKey(Schema.String)
})
export type NameCleanupItem = typeof NameCleanupItem.Type

const NameRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  value: Schema.mutableKey(Schema.String),
  rationale: Schema.mutableKey(Schema.String),
  updated_at: Schema.mutableKey(Schema.String),
  confidence: Schema.mutableKey(Schema.Number),
  target_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  entity_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  target_kind: Schema.mutableKey(Schema.NullOr(Schema.Literals(["function", "data"]))),
  symbol: Schema.mutableKey(Schema.NullOr(Schema.String)),
  entity_kind: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type NameRow = typeof NameRow.Type

/** A naming cleanup plan was refused: a duplicate, stale, unreasoned or invalid item, or no archive path. */
export class NameCleanupError extends Data.TaggedError("NameCleanupError")<{ readonly message: string }> {}

const cleanupError = (message: string) => new NameCleanupError({ message });

type NormalizeKnowledgeNamesOptions = {
  apply?: boolean;
  archivePath?: string;
  now?: string;
};

export function normalizeKnowledgeNames(db: Database, plan: readonly NameCleanupItem[], options: NormalizeKnowledgeNamesOptions) {
  return runSync(normalizeKnowledgeNamesEffect(db, plan, options));
}

export const normalizeKnowledgeNamesEffect = (db: Database, plan: readonly NameCleanupItem[], options: NormalizeKnowledgeNamesOptions) => {
  const execute = Effect.gen(function* () {
    const ids = new Set<string>();
    const changes: Array<{ item: NameCleanupItem; row: NameRow }> = [];
    const read = yield* fromSync(() => db.query<NameRow, [string]>(`SELECT f.*, t.kind target_kind, t.symbol, e.kind entity_kind
      FROM fact f LEFT JOIN target t ON t.id=f.target_id LEFT JOIN entity e ON e.id=f.entity_id
      WHERE f.id=? AND f.type='inferred_name'`));
    for (const item of plan) {
      if (ids.has(item.id)) return yield* cleanupError(`Duplicate fact ${item.id}`);
      ids.add(item.id);
      const row = yield* fromSync(() => read.get(item.id));
      if (!row || row.value !== item.expected.value || row.rationale !== item.expected.rationale
        || row.updated_at !== item.expected.updatedAt || row.confidence !== item.expected.confidence) {
        return yield* cleanupError(`Stale naming plan for ${item.id}; rebuild before applying`);
      }
      if (!item.reason.trim()) return yield* cleanupError(`Missing cleanup reason for ${item.id}`);
      if (item.action === "write") {
        const problem = inferredNameProblem(item.value, {
          ...(row.target_kind === null ? {} : { targetKind: row.target_kind }),
          symbol: row.symbol,
          ...(row.entity_kind === null ? {} : { entityKind: row.entity_kind }),
        });
        if (problem) return yield* cleanupError(`${problem}: ${item.id}: ${item.value}`);
        if (item.value === row.value) continue;
      } else if (item.action !== "clear" || item.value !== "") {
        return yield* cleanupError(`Invalid cleanup action for ${item.id}`);
      }
      changes.push({ item, row });
    }
    const report = {
      checked: plan.length,
      updated: changes.filter(({ item }) => item.action === "write").length,
      cleared: changes.filter(({ item }) => item.action === "clear").length,
      unchanged: plan.length - changes.length,
      applied: options.apply === true,
    };
    if (!options.apply) return report;
    const archivePath = options.archivePath;
    if (!archivePath) return yield* cleanupError("An archive path is required before applying names");
    // Save exact before-images, including evidence, before touching any row.
    yield* fromSync(() => {
      const archive = changes.map(({ item, row }) => ({
        operation: item,
        fact: db.query("SELECT * FROM fact WHERE id=?").get(row.id),
        evidence: db.query("SELECT * FROM evidence WHERE fact_id=? ORDER BY id").all(row.id),
      }));
      writeFileSync(archivePath, archive.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx" });
      const timestamp = options.now ?? new Date().toISOString();
      for (const { item, row } of changes) {
        if (item.action === "clear") {
          // Explicit evidence deletion also works with foreign_keys disabled on a maintenance connection.
          db.query("DELETE FROM evidence WHERE fact_id=?").run(row.id);
          db.query("DELETE FROM fact WHERE id=?").run(row.id);
        } else {
          const rationale = `${row.rationale}\n\nNaming cleanup: ${item.reason}\nPrior naming claim: ${row.value}`;
          db.query("UPDATE fact SET value=?, rationale=?, updated_at=? WHERE id=?").run(item.value, rationale, timestamp, row.id);
        }
      }
    });
    return report;
  });
  // The same BEGIN IMMEDIATE, busy retry and rollback as the knowledge store's
  // immediateTransaction (the orchestrator copy is the same code, in Effect form).
  return options.apply ? immediateTransactionEffect(db, execute) : execute;
};
