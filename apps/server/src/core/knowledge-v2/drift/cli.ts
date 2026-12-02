import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameKnowledgeRootEffect } from "@server/core/knowledge/paths.js";
import { fromSync, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import { createCodeFileCache } from "../apply/resolver.js";
import { resolveKnowledgeCheckout } from "../checkout.js";
import { parseLocator } from "../locator.js";
import { enqueueIndexTask, type SubjectRef } from "../records/index.js";
import { immediateTransaction, openKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import { flagCodeDrift } from "./flagger.js";
import { reanchorCodeDrift } from "./reanchor.js";
import { Console, Data, Effect, Schema } from "effect"
import { underTestRunner } from "../summarizer-job/under-test-runner.js";

const DriftStatus = Schema.Literals(["unchanged", "drifted", "unresolvable"])
type DriftStatus = typeof DriftStatus.Type

// DriftScanSummary stays a TypeScript type: it uses a record key `DriftStatus`.
export interface DriftScanSummary {
  scanned: number;
  flagged: number;
  enqueued: number;
  ungrouped_subjects: number;
  by_status: Record<DriftStatus, number>;
}

const SubjectRow = Schema.Struct({
  target_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  entity_id: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type SubjectRow = typeof SubjectRow.Type

const UnitRef = Schema.Struct({
  unit: Schema.mutableKey(Schema.String),
  unitEntityId: Schema.mutableKey(Schema.String)
})
type UnitRef = typeof UnitRef.Type

const DriftTaskSubject = Schema.Struct({
  target_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  entity_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  drifted: Schema.mutableKey(Schema.Number),
  unresolvable: Schema.mutableKey(Schema.Number)
})
type DriftTaskSubject = typeof DriftTaskSubject.Type

/** A kg2-drift argument is invalid, or the command would touch the default knowledge root under a test runner. */
export class DriftCliError extends Data.TaggedError("DriftCliError")<{ readonly message: string }> {}

const cliError = (message: string) => new DriftCliError({ message });

export function kg2DriftScan(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2DriftScanEffect(globals, args));
}

export const kg2DriftScanEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.gen(function* () {
    const explicitRoot = yield* optionalStringArg(args, "--knowledge-root");
    if (explicitRoot === undefined && (yield* underTestRunner)) {
      return yield* cliError(
        "kg2-drift-scan refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>",
      );
    }

    const gameId = globals.game?.gameId ?? globals.gameId ?? "melee";
    const knowledgeRoot = explicitRoot === undefined ? yield* gameKnowledgeRootEffect(gameId) : resolve(explicitRoot);
    const limit = yield* optionalNonNegativeIntegerArg(args, "--limit");
    const dryRun = args.get("--dry-run") === true;
    const enqueue = yield* booleanArg(args, "--enqueue", true);
    const explicitCheckoutRoot = yield* optionalStringArg(args, "--checkout-root");
    const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
      gameId,
      stateDir: globals.stateDir,
      ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
    }));
    yield* Console.log(`[kg2-drift-scan] checkout ${checkout.checkoutRoot} @ ${checkout.headRevision} (${checkout.source})`);
    const store = yield* fromSync(() => openKnowledgeStore({ knowledgeRoot }));
    yield* Effect.gen(function* () {
      const summary = yield* scanCodeDriftEffect(store, {
        checkoutRoot: checkout.checkoutRoot,
        headRevision: checkout.headRevision,
        limit,
        enqueue: enqueue && !dryRun,
      });
      yield* Console.log(JSON.stringify(summary));
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  });

export function kg2DriftReanchor(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(kg2DriftReanchorEffect(globals, args));
}

export const kg2DriftReanchorEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.gen(function* () {
    const explicitRoot = yield* optionalStringArg(args, "--knowledge-root");
    if (explicitRoot === undefined && (yield* underTestRunner)) {
      return yield* cliError(
        "kg2-drift-reanchor refuses to touch the default knowledge root under a test runner; pass --knowledge-root <temp dir>",
      );
    }
    const gameId = globals.game?.gameId ?? globals.gameId ?? "melee";
    const knowledgeRoot = explicitRoot === undefined ? yield* gameKnowledgeRootEffect(gameId) : resolve(explicitRoot);
    const explicitCheckoutRoot = yield* optionalStringArg(args, "--checkout-root");
    const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
      gameId,
      stateDir: globals.stateDir,
      ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
    }));
    yield* Console.log(`[kg2-drift-reanchor] checkout ${checkout.checkoutRoot} @ ${checkout.headRevision} (${checkout.source})`);
    const store = yield* fromSync(() => openKnowledgeStore({ knowledgeRoot }));
    yield* Effect.gen(function* () {
      const limit = yield* optionalNonNegativeIntegerArg(args, "--limit");
      const summary = yield* fromSync(() => reanchorCodeDrift(store, {
        checkoutRoot: checkout.checkoutRoot,
        headRevision: checkout.headRevision,
        limit,
        dryRun: args.get("--dry-run") === true,
      }));
      yield* Console.log(JSON.stringify(summary));
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  });

type ScanCodeDriftOptions = { checkoutRoot: string; headRevision?: string | undefined; limit?: number | undefined; enqueue?: boolean };

export function scanCodeDrift(store: KnowledgeStore, options: ScanCodeDriftOptions): DriftScanSummary {
  return runSync(scanCodeDriftEffect(store, options));
}

export const scanCodeDriftEffect = (
  store: KnowledgeStore,
  options: ScanCodeDriftOptions,
): Effect.Effect<DriftScanSummary, Rejected> => Effect.gen(function* () {
  const subjects = yield* fromSync(() => subjectsWithCodeEvidence(store, options.limit));
  const summary: DriftScanSummary = {
    scanned: 0,
    flagged: 0,
    enqueued: 0,
    ungrouped_subjects: 0,
    by_status: { unchanged: 0, drifted: 0, unresolvable: 0 },
  };
  let headRevision = options.headRevision;
  const codeFileCache = yield* fromSync(() => createCodeFileCache(options.checkoutRoot, { limit: 4096 }));
  const flaggedByUnit = new Map<string, UnitRef & { subjects: DriftTaskSubject[] }>();
  const ungroupedEntityIds = new Set<string>();

  for (const subject of subjects) {
    const report = yield* fromSync(() => flagCodeDrift(store, {
      subject,
      checkoutRoot: options.checkoutRoot,
      headRevision,
      codeFileCache,
    }));
    headRevision ??= report.head_revision;
    summary.scanned += 1;
    if (summary.scanned % 1_000 === 0) {
      const cacheStats = codeFileCache.stats();
      yield* Console.error(
        `[kg2-drift-scan] ${summary.scanned}/${subjects.length} subjects, cache hits ${cacheStats.hits} / misses ${cacheStats.misses}`,
      );
    }
    for (const evidence of report.evidence) summary.by_status[evidence.status] += 1;
    if (report.drifted_count + report.unresolvable_count === 0) continue;
    summary.flagged += 1;

    const entry = yield* fromSync(() => unitForSubject(store, subject));
    if (entry === null) {
      summary.ungrouped_subjects += 1;
      if (options.enqueue !== false && subject.entityId !== undefined) {
        ungroupedEntityIds.add(subject.entityId);
      }
      continue;
    }
    if (options.enqueue === false) continue;
    const key = `${entry.unitEntityId}\0${entry.unit}`;
    const batch = flaggedByUnit.get(key) ?? {
      unit: entry.unit,
      unitEntityId: entry.unitEntityId,
      subjects: [],
    };
    batch.subjects.push({
      ...(subject.targetId === undefined
        ? { entity_id: subject.entityId }
        : { target_id: subject.targetId }),
      drifted: report.drifted_count,
      unresolvable: report.unresolvable_count,
    });
    flaggedByUnit.set(key, batch);
  }

  for (const batch of flaggedByUnit.values()) {
    const payload = JSON.stringify({
      unit: batch.unit,
      unit_entity_id: batch.unitEntityId,
      subjects: batch.subjects,
      reason: "drift",
    });
    // Kept sync: the pending check and the enqueue share one BEGIN IMMEDIATE.
    const enqueued = yield* fromSync(() => immediateTransaction(store.db, () => {
      if (hasPendingDriftTask(store, batch)) return false;
      enqueueIndexTask(store, {
        id: `task:drift_recheck:${randomUUID()}`,
        pathway: "drift_recheck",
        payload,
      });
      return true;
    }));
    if (enqueued) summary.enqueued += 1;
  }

  for (const entityId of ungroupedEntityIds) {
    const payload = JSON.stringify({ entity_id: entityId, reason: "drift" });
    // Kept sync: the pending check and the enqueue share one BEGIN IMMEDIATE.
    const enqueued = yield* fromSync(() => immediateTransaction(store.db, () => {
      if (hasPendingSubjectDriftTask(store, entityId)) return false;
      enqueueIndexTask(store, {
        id: `task:drift_recheck:${randomUUID()}`,
        pathway: "drift_recheck",
        payload,
      });
      return true;
    }));
    if (enqueued) summary.enqueued += 1;
  }

  return summary;
});

export function subjectsWithCodeEvidence(store: KnowledgeStore, limit: number | undefined): SubjectRef[] {
  const rows = store.db.query<SubjectRow, [number]>(`
    WITH RECURSIVE entity_lineage(entity_id, id, kind, locator, parent_entity_id) AS (
      SELECT id, id, kind, locator, parent_entity_id
      FROM entity
      UNION ALL
      SELECT child.entity_id, parent.id, parent.kind, parent.locator, parent.parent_entity_id
      FROM entity_lineage child
      JOIN entity parent ON parent.id = child.parent_entity_id
    ), entity_unit AS (
      SELECT entity_id, MIN(locator) AS locator
      FROM entity_lineage
      WHERE kind = 'translation_unit'
      GROUP BY entity_id
    )
    SELECT fact.target_id, fact.entity_id
    FROM fact
    JOIN evidence ON evidence.fact_id = fact.id
    LEFT JOIN target ON target.id = fact.target_id
    LEFT JOIN entity ON entity.id = fact.entity_id
    LEFT JOIN entity_unit ON entity_unit.entity_id = fact.entity_id
    WHERE evidence.kind = 'code'
    GROUP BY fact.target_id, fact.entity_id
    ORDER BY
      CASE WHEN fact.target_id IS NOT NULL
        THEN target.unit
        ELSE COALESCE(entity_unit.locator, entity.parent_entity_id, entity.locator, fact.entity_id)
      END,
      CASE WHEN fact.target_id IS NOT NULL THEN 0 ELSE 1 END,
      CASE WHEN fact.target_id IS NOT NULL
        THEN target.stable_key
        ELSE COALESCE(entity.parent_entity_id, entity.locator, fact.entity_id)
      END,
      COALESCE(fact.target_id, fact.entity_id)
    LIMIT ?
  `).all(limit ?? -1);
  return rows.map((row) => row.target_id === null
    ? { entityId: row.entity_id! }
    : { targetId: row.target_id });
}

function unitForSubject(store: KnowledgeStore, subject: SubjectRef): UnitRef | null {
  if (subject.targetId !== undefined) {
    const row = store.db.query<{ unit: string; unit_entity_id: string }, [string]>(`
      SELECT unit, unit_entity_id
      FROM target
      WHERE id = ?
    `).get(subject.targetId);
    if (!row) return null;
    return { unit: row.unit, unitEntityId: row.unit_entity_id };
  }

  const ancestor = store.db.query<{ id: string; locator: string }, [string]>(`
    WITH RECURSIVE lineage(id, kind, locator, parent_entity_id) AS (
      SELECT id, kind, locator, parent_entity_id FROM entity WHERE id = ?
      UNION ALL
      SELECT parent.id, parent.kind, parent.locator, parent.parent_entity_id
      FROM entity parent
      JOIN lineage child ON child.parent_entity_id = parent.id
    )
    SELECT id, locator
    FROM lineage
    WHERE kind = 'translation_unit'
    LIMIT 1
  `).get(subject.entityId);
  const unitEntity = ancestor ?? unitEntityForEvidence(store, subject.entityId);
  if (!unitEntity) return null;
  const target = store.db.query<{ unit: string }, [string]>(`
    SELECT unit
    FROM target
    WHERE unit_entity_id = ?
    ORDER BY CASE identity_status WHEN 'current' THEN 0 ELSE 1 END, id
    LIMIT 1
  `).get(unitEntity.id);
  return { unit: target?.unit ?? unitEntity.locator, unitEntityId: unitEntity.id };
}

function unitEntityForEvidence(
  store: KnowledgeStore,
  entityId: string,
): { id: string; locator: string } | null {
  const locators = store.db.query<{ locator: string }, [string]>(`
    SELECT evidence.locator
    FROM fact
    CROSS JOIN evidence ON evidence.fact_id = fact.id
    WHERE fact.entity_id = ? AND evidence.kind = 'code'
    ORDER BY evidence.id
  `).all(entityId);
  const findUnit = store.db.query<{ id: string; locator: string }, [string]>(`
    SELECT id, locator
    FROM entity
    WHERE kind = 'translation_unit' AND locator = ?
    LIMIT 1
  `);
  for (const row of locators) {
    try {
      const parsed = parseLocator(row.locator, "code");
      if (parsed.kind !== "code") continue;
      const unit = findUnit.get(parsed.path);
      if (unit) return unit;
    } catch {
      continue;
    }
  }
  return null;
}

function hasPendingDriftTask(store: KnowledgeStore, unit: UnitRef): boolean {
  return store.db.query<{ found: number }, [string, string]>(`
    SELECT 1 AS found
    FROM index_task
    WHERE pathway = 'drift_recheck'
      AND done_at IS NULL
      AND (
        CASE WHEN json_valid(payload)
          THEN COALESCE(
            json_extract(payload, '$.unit_entity_id'),
            json_extract(payload, '$.task_payload.unit_entity_id')
          )
        END = ?
        OR CASE WHEN json_valid(payload)
          THEN COALESCE(
            json_extract(payload, '$.unit'),
            json_extract(payload, '$.task_payload.unit')
          )
        END = ?
      )
    LIMIT 1
  `).get(unit.unitEntityId, unit.unit) !== null;
}

function hasPendingSubjectDriftTask(store: KnowledgeStore, entityId: string): boolean {
  return store.db.query<{ found: number }, [string]>(`
    SELECT 1 AS found
    FROM index_task
    WHERE pathway = 'drift_recheck'
      AND done_at IS NULL
      AND CASE WHEN json_valid(payload)
        THEN COALESCE(
          json_extract(payload, '$.entity_id'),
          json_extract(payload, '$.task_payload.entity_id')
        )
      END = ?
    LIMIT 1
  `).get(entityId) !== null;
}

const optionalStringArg = (args: Map<string, string | true>, name: string): Effect.Effect<string | undefined, DriftCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || value.trim().length === 0) return Effect.fail(cliError(`${name} requires a value`));
  return Effect.succeed(value);
};

const optionalNonNegativeIntegerArg = (args: Map<string, string | true>, name: string): Effect.Effect<number | undefined, DriftCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return Effect.fail(cliError(`${name} requires a non-negative integer`));
  }
  return Effect.succeed(Number(value));
};

const booleanArg = (args: Map<string, string | true>, name: string, fallback: boolean): Effect.Effect<boolean, DriftCliError> => {
  const value = args.get(name);
  if (value === undefined) return Effect.succeed(fallback);
  if (value === true || value === "true") return Effect.succeed(true);
  if (value === "false") return Effect.succeed(false);
  return Effect.fail(cliError(`${name} requires true or false`));
};
