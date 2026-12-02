import {
  agentRuns as kernelAgentRuns,
  containers as kernelContainers,
  piAgentSessions as kernelPiAgentSessions,
  traceEvents as kernelTraceEvents,
  type KernelDatabase,
  type NewContainer,
} from "@codecaine-ai/agent-kernel-db";
import { and, eq, exists, like, not, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

// The linked package owns a separate Drizzle declaration. Erase that private
// type identity only at this database adapter boundary.
const agentRuns = kernelAgentRuns as any;
const containers = kernelContainers as any;
const piAgentSessions = kernelPiAgentSessions as any;
const traceEvents = kernelTraceEvents as any;

import { MELEE_KERNEL_ID } from "./config.js";
import { getDefaultMeleeKernelRuntime } from "./runtime.js";
import {
  buildMeleeContainer,
  meleeIntakeContainerId,
  meleeKnowledgeContainerId,
  meleeRootContainerId,
  meleeRunContainerId,
  meleeSyncContainerId,
  meleeSyncIntakeContainerId,
  meleeSyncWorkflowContainerId,
  meleeSyncWorkflowIntakeContainerId,
  meleeSyncWorkflowIntakeItemContainerId,
  meleeSyncWorkflowIntakePostmortemContainerId,
  meleeSyncWorkflowKnowledgeContainerId,
  type MeleeCycleRef,
} from "./session-mapping.js";
import { Console, Data, Effect, Schema } from "effect"
import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";

/** The migration was given a bad sync id or found nothing to migrate. */
export class SyncTraceMigrationError extends Data.TaggedError("SyncTraceMigrationError")<{
  readonly message: string;
}> {}

export const SyncTraceMigrationContainerRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  kernelId: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.String),
  appKey: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Unknown))),
  label: Schema.mutableKey(Schema.NullOr(Schema.String)),
  status: Schema.mutableKey(Schema.String),
  parentContainerId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  phase: Schema.mutableKey(Schema.NullOr(Schema.String)),
  phaseVocabulary: Schema.mutableKey(Schema.NullOr(Schema.mutable(Schema.Array(Schema.Unknown)))),
  workingDir: Schema.mutableKey(Schema.NullOr(Schema.String)),
  metadata: Schema.mutableKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  usageInputTokens: Schema.mutableKey(Schema.Number),
  usageOutputTokens: Schema.mutableKey(Schema.Number),
  usageCacheRead: Schema.mutableKey(Schema.Number),
  usageCacheWrite: Schema.mutableKey(Schema.Number),
  usageCostEstimate: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  createdAt: Schema.mutableKey(Schema.String),
  startedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  endedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type SyncTraceMigrationContainerRow = typeof SyncTraceMigrationContainerRow.Type

export const SyncTraceContainerRewrite = Schema.Struct({
  oldId: Schema.mutableKey(Schema.String),
  newId: Schema.mutableKey(Schema.String),
  row: Schema.mutableKey(SyncTraceMigrationContainerRow)
})
export type SyncTraceContainerRewrite = typeof SyncTraceContainerRewrite.Type

export const SyncTraceScopedEventMove = Schema.Struct({
  oldContainerId: Schema.mutableKey(Schema.String),
  newContainerId: Schema.mutableKey(Schema.String)
})
export type SyncTraceScopedEventMove = typeof SyncTraceScopedEventMove.Type

export interface SyncTraceMigrationPlan {
  syncId: string;
  refs: MeleeCycleRef[];
  parents: SyncTraceMigrationContainerRow[];
  rewrites: SyncTraceContainerRewrite[];
  scopedEventMoves: SyncTraceScopedEventMove[];
}

export interface SyncTraceMigrationDatabasePort {
  transaction<T>(operation: (tx: SyncTraceMigrationDatabasePort) => Promise<T>): Promise<T>;
  findContainersReferencingSync(syncId: string): Promise<SyncTraceMigrationContainerRow[]>;
  findContainersUnderRoots(rootIds: string[]): Promise<SyncTraceMigrationContainerRow[]>;
  insertContainers(rows: SyncTraceMigrationContainerRow[]): Promise<number>;
  repointChildContainers(rewrites: SyncTraceContainerRewrite[]): Promise<number>;
  repointTraceEvents(rewrites: SyncTraceContainerRewrite[]): Promise<number>;
  repointAgentRuns(rewrites: SyncTraceContainerRewrite[]): Promise<number>;
  repointPiAgentSessions(rewrites: SyncTraceContainerRewrite[]): Promise<number>;
  repointScopedTraceEvents(syncId: string, moves: SyncTraceScopedEventMove[]): Promise<number>;
  deleteEmptyContainers(oldIds: string[]): Promise<number>;
}

export interface RunSyncTraceMigrationOptions {
  syncId: string;
  claimIntakeItems?: boolean;
  dryRun?: boolean;
  db?: unknown;
  port?: SyncTraceMigrationDatabasePort;
  now?: string;
}

export const SyncTraceMigrationSummary = Schema.Struct({
  syncId: Schema.mutableKey(Schema.String),
  dryRun: Schema.mutableKey(Schema.Boolean),
  claimedIntakeItems: Schema.mutableKey(Schema.Boolean),
  cycleCount: Schema.mutableKey(Schema.Number),
  parentContainersPlanned: Schema.mutableKey(Schema.Number),
  containersPlanned: Schema.mutableKey(Schema.Number),
  containersInserted: Schema.mutableKey(Schema.Number),
  childContainersRepointed: Schema.mutableKey(Schema.Number),
  traceEventsRepointed: Schema.mutableKey(Schema.Number),
  agentRunsRepointed: Schema.mutableKey(Schema.Number),
  piAgentSessionsRepointed: Schema.mutableKey(Schema.Number),
  containersDeleted: Schema.mutableKey(Schema.Number)
})
export type SyncTraceMigrationSummary = typeof SyncTraceMigrationSummary.Type

function assertSyncId(syncId: string): Effect.Effect<string, SyncTraceMigrationError> {
  const normalized = syncId.trim();
  return /^sync-[a-z0-9][a-z0-9._-]*$/i.test(normalized)
    ? Effect.succeed(normalized)
    : Effect.fail(new SyncTraceMigrationError({ message: "--sync-id must be a nonblank id beginning with 'sync-'" }));
}

function metadataText(row: SyncTraceMigrationContainerRow): string {
  return JSON.stringify(row.metadata ?? {});
}

function rowReferencesSync(row: SyncTraceMigrationContainerRow, syncId: string): boolean {
  return row.id.includes(syncId) || metadataText(row).includes(syncId);
}

function metadataString(row: SyncTraceMigrationContainerRow, key: string): string | null {
  const value = row.metadata?.[key];
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return null;
  return value.trim() || null;
}

function refForRow(row: SyncTraceMigrationContainerRow): MeleeCycleRef | null {
  const gameId = metadataString(row, "gameId");
  const sessionId = metadataString(row, "sessionId");
  return gameId && sessionId ? { gameId, sessionId } : null;
}

function refKey(ref: MeleeCycleRef): string {
  return `${ref.gameId}\n${ref.sessionId}`;
}

function prIdForPostmortem(row: SyncTraceMigrationContainerRow): string | null {
  const explicit = metadataString(row, "prId");
  if (explicit) return explicit.replace(/^#/, "");
  const claimId = metadataString(row, "claimId") ?? metadataString(row, "itemId");
  const claimMatch = claimId?.match(/^pr[-:#]?([0-9]+)(?:\b|-)/i);
  if (claimMatch?.[1]) return claimMatch[1];
  const labelMatch = row.label?.match(/\bPR\s*#?([0-9]+)\b/i);
  if (labelMatch?.[1]) return labelMatch[1];
  const idMatch = row.id.match(/:postmortem:pr[-:#]?([0-9]+)(?:\b|-)/i);
  return idMatch?.[1] ?? null;
}

function rowDepth(row: Pick<SyncTraceMigrationContainerRow, "id">): number {
  return row.id.split(":").length;
}

function postmortemDescendantSuffix(id: string): string {
  const marker = ":postmortem:";
  const claimStart = id.indexOf(marker);
  if (claimStart < 0) return "";
  const suffixStart = id.indexOf(":", claimStart + marker.length);
  return suffixStart < 0 ? "" : id.slice(suffixStart);
}

function parentRow(
  ref: MeleeCycleRef,
  syncId: string,
  kind: "sync" | "intake" | "intake-item" | "knowledge",
  id: string,
  parentContainerId: string,
  now: string,
  prId?: string,
): SyncTraceMigrationContainerRow {
  const built = buildMeleeContainer({
    kind,
    ref,
    startedAt: now,
    metadata: {
      runId: syncId,
      syncId,
      ...(prId ? { prId } : {}),
    },
  });
  return {
    id,
    kernelId: built.kernelId,
    kind: built.kind,
    appKey: [id],
    label: built.label ?? null,
    status: built.status ?? "running",
    parentContainerId,
    phase: built.phase ?? null,
    phaseVocabulary: built.phaseVocabulary ?? null,
    workingDir: built.workingDir ?? null,
    metadata: {
      ...(built.metadata ?? {}),
      runId: syncId,
      syncId,
      containerId: id,
      ...(prId ? { prId } : {}),
    },
    usageInputTokens: built.usageInputTokens ?? 0,
    usageOutputTokens: built.usageOutputTokens ?? 0,
    usageCacheRead: built.usageCacheRead ?? 0,
    usageCacheWrite: built.usageCacheWrite ?? 0,
    usageCostEstimate: built.usageCostEstimate ?? null,
    createdAt: built.createdAt,
    startedAt: built.startedAt ?? null,
    endedAt: built.endedAt ?? null,
  };
}

function copiedRow(
  row: SyncTraceMigrationContainerRow,
  newId: string,
  newParentContainerId: string | null,
  syncId: string,
): SyncTraceMigrationContainerRow {
  return {
    ...row,
    id: newId,
    appKey: [newId],
    parentContainerId: newParentContainerId,
    metadata: {
      ...(row.metadata ?? {}),
      runId: syncId,
      syncId,
      containerId: newId,
    },
  };
}

export interface PlanSyncTraceHierarchyMigrationInput {
  syncId: string;
  refs: MeleeCycleRef[];
  containers: SyncTraceMigrationContainerRow[];
  claimIntakeItems?: boolean | undefined;
  now?: string | undefined;
}

/** Pure rewrite planner. It never reads from or writes to the database. */
export function planSyncTraceHierarchyMigration(input: PlanSyncTraceHierarchyMigrationInput): SyncTraceMigrationPlan {
  return runSync(planSyncTraceHierarchyMigrationEffect(input));
}

const planSyncTraceHierarchyMigrationEffect = Effect.fn("planSyncTraceHierarchyMigration")(function* (
  input: PlanSyncTraceHierarchyMigrationInput,
) {
  const syncId = yield* assertSyncId(input.syncId);
  const now = input.now ?? new Date().toISOString();
  const refsByRoot = new Map(input.refs.map((ref) => [meleeRootContainerId(ref), ref]));
  const parents = new Map<string, SyncTraceMigrationContainerRow>();
  const rewriteIds = new Map<string, string>();
  const scopedEventMoves = new Map<string, SyncTraceScopedEventMove>();

  const addParent = (row: SyncTraceMigrationContainerRow): void => {
    parents.set(row.id, row);
  };
  const addBaseParents = (ref: MeleeCycleRef): { sync: string; intake: string; knowledge: string } => {
    const root = meleeRootContainerId(ref);
    const sync = meleeSyncWorkflowContainerId(ref, syncId);
    const intake = meleeSyncWorkflowIntakeContainerId(ref, syncId);
    const knowledge = meleeSyncWorkflowKnowledgeContainerId(ref, syncId);
    addParent(parentRow(ref, syncId, "sync", sync, root, now));
    addParent(parentRow(ref, syncId, "intake", intake, sync, now));
    addParent(parentRow(ref, syncId, "knowledge", knowledge, sync, now));
    return { sync, intake, knowledge };
  };

  for (const [root, ref] of refsByRoot) {
    const next = addBaseParents(ref);
    const legacySync = meleeSyncContainerId(ref);
    const legacySyncIntake = meleeSyncIntakeContainerId(ref);
    const legacyKnowledge = meleeKnowledgeContainerId(ref);
    for (const [oldContainerId, newContainerId] of [
      [legacySync, next.sync],
      [legacySyncIntake, next.sync],
      [legacyKnowledge, next.knowledge],
    ] as const) {
      scopedEventMoves.set(`${oldContainerId}\n${newContainerId}`, { oldContainerId, newContainerId });
    }

    const legacyRunPrefix = `${meleeRunContainerId({ ...ref, runId: syncId })}:epoch:`;
    const legacyIntakePrefix = `${meleeIntakeContainerId(ref)}:pr:`;
    const legacyKnowledgePrefix = `${legacyKnowledge}:`;
    const legacySyncIntakePrefix = `${legacySyncIntake}:`;
    const rows = input.containers.filter((row) => row.id === root || row.id.startsWith(`${root}:`));

    for (const row of rows) {
      if (row.id.startsWith(legacyRunPrefix) && row.id.includes(":postmortem:")) {
        const prId = prIdForPostmortem(row);
        if (!prId) continue;
        const itemId = meleeSyncWorkflowIntakeItemContainerId(ref, syncId, prId);
        addParent(parentRow(ref, syncId, "intake-item", itemId, next.intake, now, prId));
        rewriteIds.set(
          row.id,
          `${meleeSyncWorkflowIntakePostmortemContainerId(ref, syncId, prId)}${postmortemDescendantSuffix(row.id)}`,
        );
        continue;
      }

      if (input.claimIntakeItems && row.id.startsWith(legacyIntakePrefix)) {
        rewriteIds.set(row.id, `${next.intake}${row.id.slice(meleeIntakeContainerId(ref).length)}`);
        continue;
      }

      if (row.id.startsWith(legacySyncIntakePrefix) && rowReferencesSync(row, syncId)) {
        rewriteIds.set(row.id, `${next.sync}${row.id.slice(legacySyncIntake.length)}`);
        continue;
      }

      if (row.id.startsWith(legacyKnowledgePrefix) && rowReferencesSync(row, syncId)) {
        rewriteIds.set(row.id, `${next.knowledge}${row.id.slice(legacyKnowledge.length)}`);
      }
    }
  }

  const rowsById = new Map(input.containers.map((row) => [row.id, row]));
  const rewrites = [...rewriteIds.entries()].map(([oldId, newId]) => {
    const row = rowsById.get(oldId);
    // Every rewrite id comes from a row of input.containers.
    invariant(row, `Missing planned source container ${oldId}`);
    const mappedParent = row.parentContainerId ? rewriteIds.get(row.parentContainerId) : null;
    let newParentContainerId = mappedParent ?? row.parentContainerId;
    for (const [root, ref] of refsByRoot) {
      if (!(oldId === root || oldId.startsWith(`${root}:`))) continue;
      const oldIntake = meleeIntakeContainerId(ref);
      const oldKnowledge = meleeKnowledgeContainerId(ref);
      const oldSyncIntake = meleeSyncIntakeContainerId(ref);
      if (row.parentContainerId === oldIntake) {
        newParentContainerId = meleeSyncWorkflowIntakeContainerId(ref, syncId);
      } else if (row.parentContainerId === oldKnowledge) {
        newParentContainerId = meleeSyncWorkflowKnowledgeContainerId(ref, syncId);
      } else if (row.parentContainerId === oldSyncIntake) {
        newParentContainerId = meleeSyncWorkflowContainerId(ref, syncId);
      } else if (!mappedParent && oldId.includes(":postmortem:")) {
        const prId = prIdForPostmortem(row);
        if (prId) newParentContainerId = meleeSyncWorkflowIntakeItemContainerId(ref, syncId, prId);
      }
      break;
    }
    const copied = copiedRow(row, newId, newParentContainerId, syncId);
    if (oldId.includes(":postmortem:") && postmortemDescendantSuffix(oldId) === "") {
      const prId = prIdForPostmortem(row) ?? "item";
      copied.kind = "intake-postmortem";
      copied.label = `PR #${prId} postmortem`;
      copied.phase = "postmortem";
      copied.metadata = {
        ...(copied.metadata ?? {}),
        containerKind: "intake-postmortem",
        prId,
      };
    }
    return {
      oldId,
      newId,
      row: copied,
    };
  }).sort((a, b) => rowDepth(a.row) - rowDepth(b.row));

  const usedParentIds = new Set<string>();
  for (const rewrite of rewrites) {
    let parentId = rewrite.row.parentContainerId;
    while (parentId && parents.has(parentId)) {
      usedParentIds.add(parentId);
      parentId = parents.get(parentId)?.parentContainerId ?? null;
    }
  }
  for (const move of scopedEventMoves.values()) usedParentIds.add(move.newContainerId);
  const rewriteTargetIds = new Set(rewrites.map((rewrite) => rewrite.newId));
  const selectedParents = [...parents.values()]
    .filter((row) => usedParentIds.has(row.id) && !rewriteTargetIds.has(row.id))
    .sort((a, b) => rowDepth(a) - rowDepth(b));

  const plan: SyncTraceMigrationPlan = {
    syncId,
    refs: [...refsByRoot.values()],
    parents: selectedParents,
    rewrites,
    scopedEventMoves: [...scopedEventMoves.values()],
  };
  return plan;
});

function databaseRow(row: Record<string, unknown>): SyncTraceMigrationContainerRow {
  return {
    id: String(row.id),
    kernelId: String(row.kernelId),
    kind: String(row.kind),
    appKey: Array.isArray(row.appKey) ? row.appKey : [],
    label: row.label == null ? null : String(row.label),
    status: String(row.status),
    parentContainerId: row.parentContainerId == null ? null : String(row.parentContainerId),
    phase: row.phase == null ? null : String(row.phase),
    phaseVocabulary: Array.isArray(row.phaseVocabulary) ? row.phaseVocabulary : null,
    workingDir: row.workingDir == null ? null : String(row.workingDir),
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : null,
    usageInputTokens: Number(row.usageInputTokens ?? 0),
    usageOutputTokens: Number(row.usageOutputTokens ?? 0),
    usageCacheRead: Number(row.usageCacheRead ?? 0),
    usageCacheWrite: Number(row.usageCacheWrite ?? 0),
    usageCostEstimate: row.usageCostEstimate == null ? null : Number(row.usageCostEstimate),
    createdAt: String(row.createdAt),
    startedAt: row.startedAt == null ? null : String(row.startedAt),
    endedAt: row.endedAt == null ? null : String(row.endedAt),
  };
}

/** A sync SQLite step as a port Promise: a throw rejects it. */
const asPort = <A>(step: () => A): Promise<A> => runPromise(fromSync(step));

function createSqlitePort(db: KernelDatabase, inTransaction = false): SyncTraceMigrationDatabasePort {
  const database = db as any;
  const childContainers = alias(containers, "child") as any;
  const run = (statement: ReturnType<typeof sql>) => fromSync(() => database.run(statement));
  // The port methods return Promises: the migration and its tests call them through that contract.
  const port: SyncTraceMigrationDatabasePort = {
    transaction: <T>(operation: (tx: SyncTraceMigrationDatabasePort) => Promise<T>): Promise<T> => {
      const inner = fromPromise(() => operation(createSqlitePort(db, true)));
      if (inTransaction) return runPromise(inner);
      return runPromise(
        run(sql`BEGIN IMMEDIATE`).pipe(
          Effect.andThen(
            inner.pipe(
              Effect.tap(() => run(sql`COMMIT`)),
              Effect.tapError(() => run(sql`ROLLBACK`)),
            ),
          ),
        ),
      );
    },
    findContainersReferencingSync: (syncId) =>
      asPort(() => {
        const pattern = `%${syncId}%`;
        const eventReferencesSync = database.select({ one: sql<number>`1` })
          .from(traceEvents)
          .where(and(
            eq(traceEvents.containerId, containers.id),
            or(
              eq(traceEvents.runId, syncId),
              sql<boolean>`cast(${traceEvents.eventData} as text) like ${pattern}`,
            ),
          ));
        const rows = database.select().from(containers).where(and(
          eq(containers.kernelId, MELEE_KERNEL_ID),
          or(
            like(containers.id, pattern),
            sql<boolean>`coalesce(cast(${containers.metadata} as text), '{}') like ${pattern}`,
            exists(eventReferencesSync),
          ),
        )).orderBy(containers.id).all();
        return rows.map((row: Record<string, unknown>) => databaseRow(row));
      }),
    findContainersUnderRoots: (rootIds) =>
      asPort(() => {
        if (rootIds.length === 0) return [];
        const clauses = rootIds.map((rootId) => or(
          eq(containers.id, rootId),
          like(containers.id, `${rootId}:%`),
        ));
        const rows = database.select().from(containers).where(and(
          eq(containers.kernelId, MELEE_KERNEL_ID),
          or(...clauses),
        )).orderBy(containers.id).all();
        return rows.map((row: Record<string, unknown>) => databaseRow(row));
      }),
    insertContainers: (rows) =>
      asPort(() => {
        let inserted = 0;
        for (const row of rows) {
          const result = database.insert(containers)
            .values(row as unknown as NewContainer)
            .onConflictDoNothing()
            .returning({ id: containers.id })
            .all();
          inserted += result.length;
        }
        return inserted;
      }),
    repointChildContainers: (rewrites) =>
      asPort(() => {
        let updated = 0;
        for (const rewrite of rewrites) {
          updated += database.update(containers)
            .set({ parentContainerId: rewrite.newId })
            .where(and(
              eq(containers.parentContainerId, rewrite.oldId),
              not(eq(containers.id, rewrite.newId)),
            ))
            .returning({ id: containers.id })
            .all().length;
        }
        return updated;
      }),
    repointTraceEvents: (rewrites) =>
      asPort(() => {
        let updated = 0;
        for (const rewrite of rewrites) {
          updated += database.update(traceEvents)
            .set({ containerId: rewrite.newId })
            .where(eq(traceEvents.containerId, rewrite.oldId))
            .returning({ id: traceEvents.eventId })
            .all().length;
        }
        return updated;
      }),
    repointAgentRuns: (rewrites) =>
      asPort(() => {
        let updated = 0;
        for (const rewrite of rewrites) {
          updated += database.update(agentRuns)
            .set({ containerId: rewrite.newId })
            .where(eq(agentRuns.containerId, rewrite.oldId))
            .returning({ id: agentRuns.id })
            .all().length;
        }
        return updated;
      }),
    repointPiAgentSessions: (rewrites) =>
      asPort(() => {
        let updated = 0;
        for (const rewrite of rewrites) {
          updated += database.update(piAgentSessions)
            .set({ containerId: rewrite.newId })
            .where(eq(piAgentSessions.containerId, rewrite.oldId))
            .returning({ id: piAgentSessions.id })
            .all().length;
        }
        return updated;
      }),
    repointScopedTraceEvents: (syncId, moves) =>
      asPort(() => {
        let updated = 0;
        const pattern = `%${syncId}%`;
        for (const move of moves) {
          updated += database.update(traceEvents)
            .set({ containerId: move.newContainerId })
            .where(and(
              eq(traceEvents.containerId, move.oldContainerId),
              sql<boolean>`cast(${traceEvents.eventData} as text) like ${pattern}`,
            ))
            .returning({ id: traceEvents.eventId })
            .all().length;
        }
        return updated;
      }),
    deleteEmptyContainers: (oldIds) =>
      asPort(() => {
        let deleted = 0;
        const deepestFirst = [...oldIds].sort((a, b) => b.split(":").length - a.split(":").length);
        for (const oldId of deepestFirst) {
          deleted += database.delete(containers).where(and(
            eq(containers.id, oldId),
            notExists(
              database.select({ id: childContainers.id }).from(childContainers)
                .where(eq(childContainers.parentContainerId, containers.id)),
            ),
            notExists(
              database.select({ id: traceEvents.eventId }).from(traceEvents)
                .where(eq(traceEvents.containerId, containers.id)),
            ),
            notExists(
              database.select({ id: agentRuns.id }).from(agentRuns)
                .where(eq(agentRuns.containerId, containers.id)),
            ),
            notExists(
              database.select({ id: piAgentSessions.id }).from(piAgentSessions)
                .where(eq(piAgentSessions.containerId, containers.id)),
            ),
          )).returning({ id: containers.id }).all().length;
        }
        return deleted;
      }),
  };
  return port;
}

/** Apply a migration plan inside a port transaction. The transaction awaits its Promise. */
const applyMigrationPlan = (
  tx: SyncTraceMigrationDatabasePort,
  syncId: string,
  plan: SyncTraceMigrationPlan,
  summary: SyncTraceMigrationSummary,
): Promise<SyncTraceMigrationSummary> =>
  runPromise(
    Effect.gen(function* () {
      summary.containersInserted += yield* fromPromise(() => tx.insertContainers(plan.parents));
      summary.containersInserted += yield* fromPromise(() => tx.insertContainers(plan.rewrites.map((rewrite) => rewrite.row)));
      summary.childContainersRepointed += yield* fromPromise(() => tx.repointChildContainers(plan.rewrites));
      summary.traceEventsRepointed += yield* fromPromise(() => tx.repointTraceEvents(plan.rewrites));
      summary.agentRunsRepointed += yield* fromPromise(() => tx.repointAgentRuns(plan.rewrites));
      summary.piAgentSessionsRepointed += yield* fromPromise(() => tx.repointPiAgentSessions(plan.rewrites));
      summary.traceEventsRepointed += yield* fromPromise(() => tx.repointScopedTraceEvents(syncId, plan.scopedEventMoves));
      summary.containersDeleted += yield* fromPromise(() =>
        tx.deleteEmptyContainers(plan.rewrites.map((rewrite) => rewrite.oldId)),
      );
      return summary;
    }),
  );

const runSyncTraceHierarchyMigrationEffect = Effect.fn("runSyncTraceHierarchyMigration")(function* (
  options: RunSyncTraceMigrationOptions,
) {
  const syncId = yield* assertSyncId(options.syncId);
  if (!options.port && !options.db) {
    return yield* new SyncTraceMigrationError({ message: "Migration requires a database or database port" });
  }
  const port = options.port ?? createSqlitePort(options.db as KernelDatabase);
  const discovery = yield* fromPromise(() => port.findContainersReferencingSync(syncId));
  const refsByKey = new Map<string, MeleeCycleRef>();
  for (const row of discovery) {
    const ref = refForRow(row);
    if (ref) refsByKey.set(refKey(ref), ref);
  }
  const refs = [...refsByKey.values()];
  if (refs.length === 0) {
    return yield* new SyncTraceMigrationError({
      message: `No kernel containers with gameId/sessionId metadata reference ${syncId}`,
    });
  }
  const rootIds = refs.map(meleeRootContainerId);
  const containers = yield* fromPromise(() => port.findContainersUnderRoots(rootIds));
  const plan = yield* planSyncTraceHierarchyMigrationEffect({
    syncId,
    refs,
    containers,
    claimIntakeItems: options.claimIntakeItems,
    now: options.now,
  });
  const summary: SyncTraceMigrationSummary = {
    syncId,
    dryRun: options.dryRun === true,
    claimedIntakeItems: options.claimIntakeItems === true,
    cycleCount: refs.length,
    parentContainersPlanned: plan.parents.length,
    containersPlanned: plan.rewrites.length,
    containersInserted: 0,
    childContainersRepointed: 0,
    traceEventsRepointed: 0,
    agentRunsRepointed: 0,
    piAgentSessionsRepointed: 0,
    containersDeleted: 0,
  };
  if (options.dryRun) return summary;

  return yield* fromPromise(() => port.transaction((tx) => applyMigrationPlan(tx, syncId, plan, summary)));
});

export function runSyncTraceHierarchyMigration(
  options: RunSyncTraceMigrationOptions,
): Promise<SyncTraceMigrationSummary> {
  return runPromise(runSyncTraceHierarchyMigrationEffect(options));
}

const CliArgs = Schema.Struct({
  syncId: Schema.mutableKey(Schema.String),
  claimIntakeItems: Schema.mutableKey(Schema.Boolean),
  dryRun: Schema.mutableKey(Schema.Boolean)
})
type CliArgs = typeof CliArgs.Type

const usageError = () =>
  new SyncTraceMigrationError({
    message: "Usage: bun migrate-sync-trace-hierarchy.ts --sync-id <sync-id> [--claim-intake-items] [--dry-run]",
  });

const parseSyncTraceMigrationArgsEffect = Effect.fn("parseSyncTraceMigrationArgs")(function* (argv: string[]) {
  let syncId: string | null = null;
  let claimIntakeItems = false;
  let dryRun = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--sync-id") {
      const value = argv[++index];
      if (!value) return yield* usageError();
      syncId = value;
    } else if (arg === "--claim-intake-items") {
      claimIntakeItems = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      return yield* usageError();
    }
  }
  if (!syncId) return yield* usageError();
  const args: CliArgs = { syncId: yield* assertSyncId(syncId), claimIntakeItems, dryRun };
  return args;
});

export function parseSyncTraceMigrationArgs(argv: string[]): CliArgs {
  return runSync(parseSyncTraceMigrationArgsEffect(argv));
}

const main = Effect.gen(function* () {
  const args = yield* parseSyncTraceMigrationArgsEffect(process.argv.slice(2));
  const runtime = yield* fromPromise(() => getDefaultMeleeKernelRuntime());
  if (!runtime) return yield* new SyncTraceMigrationError({ message: "Melee kernel runtime is unavailable" });
  yield* runSyncTraceHierarchyMigrationEffect({ db: runtime.db, ...args }).pipe(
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
