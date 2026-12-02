import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import {
  campaigns,
  immediateTransactionEffect,
  now,
  savePoints,
  type CampaignRow,
  type SavePointRow,
  type StateStore,
} from "@server/core/orchestrator-state";
import { fromSync, runSync } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

export const SavePointTrigger = Schema.Literals(["manual", "init", "pause", "checkpoint", "qa", "ship", "sync", "fresh", "epoch", "baseline", "epoch_finish", "pr_sync"])
export type SavePointTrigger = typeof SavePointTrigger.Type

export const CampaignRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  branch: Schema.mutableKey(Schema.NullOr(Schema.String)),
  baseRef: Schema.mutableKey(Schema.String),
  createdAt: Schema.mutableKey(Schema.String)
})
export type CampaignRecord = typeof CampaignRecord.Type

export const SavePointRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  campaignId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  triggerKind: Schema.mutableKey(SavePointTrigger),
  label: Schema.mutableKey(Schema.NullOr(Schema.String)),
  commitSha: Schema.mutableKey(Schema.NullOr(Schema.String)),
  branch: Schema.mutableKey(Schema.NullOr(Schema.String)),
  baseRef: Schema.mutableKey(Schema.NullOr(Schema.String)),
  baseSha: Schema.mutableKey(Schema.NullOr(Schema.String)),
  worktreeDirty: Schema.mutableKey(Schema.Boolean),
  committed: Schema.mutableKey(Schema.Boolean),
  matchedCodePercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  reportPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  reportChangesPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  boardSnapshotPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  artifactDir: Schema.mutableKey(Schema.NullOr(Schema.String)),
  payload: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
  createdAt: Schema.mutableKey(Schema.String)
})
export type SavePointRecord = typeof SavePointRecord.Type

export const SavePointInput = Schema.Struct({
  id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  campaignId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  triggerKind: Schema.mutableKey(SavePointTrigger),
  label: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  commitSha: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  branch: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  baseRef: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  baseSha: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  worktreeDirty: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  committed: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  matchedCodePercent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  reportPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  reportChangesPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  boardSnapshotPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  artifactDir: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  payload: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type SavePointInput = typeof SavePointInput.Type

function campaignFromRow(row: CampaignRow): CampaignRecord {
  return {
    id: row.id,
    gameId: row.gameId,
    branch: row.branch ? String(row.branch) : null,
    baseRef: row.baseRef,
    createdAt: row.createdAt,
  };
}

function savePointFromRow(row: SavePointRow): SavePointRecord {
  return {
    id: row.id,
    campaignId: row.campaignId,
    runId: row.runId,
    triggerKind: row.triggerKind as SavePointTrigger,
    label: row.label ? String(row.label) : null,
    commitSha: row.commitSha ? String(row.commitSha) : null,
    branch: row.branch ? String(row.branch) : null,
    baseRef: row.baseRef ? String(row.baseRef) : null,
    baseSha: row.baseSha ? String(row.baseSha) : null,
    worktreeDirty: row.worktreeDirty,
    committed: row.committed,
    matchedCodePercent: row.matchedCodePercent,
    reportPath: row.reportPath ? String(row.reportPath) : null,
    reportChangesPath: row.reportChangesPath ? String(row.reportChangesPath) : null,
    boardSnapshotPath: row.boardSnapshotPath ? String(row.boardSnapshotPath) : null,
    artifactDir: row.artifactDir ? String(row.artifactDir) : null,
    payload: row.payloadJson,
    createdAt: row.createdAt,
  };
}

/**
 * One campaign per state dir: the long-lived canonical timeline a game's
 * runs, save points, and ledger all hang off. Returns the existing campaign
 * when present so repeated calls are idempotent.
 */
export function ensureCampaign(store: StateStore, input: EnsureCampaignInput): CampaignRecord {
  return runSync(ensureCampaignEffect(store, input));
}

interface EnsureCampaignInput { gameId?: string | null; branch?: string | null; baseRef?: string }

export const ensureCampaignEffect = (store: StateStore, input: EnsureCampaignInput) => Effect.gen(function* () {
  const existing = yield* fromSync(() => store.orm.select().from(campaigns).orderBy(campaigns.createdAt).limit(1).get());
  if (existing) {
    const branch = input.branch;
    if (branch && !existing.branch) {
      yield* fromSync(() => store.orm.update(campaigns).set({ branch }).where(eq(campaigns.id, existing.id)).run());
      existing.branch = branch;
    }
    return campaignFromRow(existing);
  }
  const campaign: CampaignRecord = {
    id: randomUUID(),
    gameId: input.gameId ?? null,
    branch: input.branch ?? null,
    baseRef: input.baseRef ?? "origin/master",
    createdAt: now(),
  };
  yield* immediateTransactionEffect(store.db, fromSync(() => {
    store.orm
      .insert(campaigns)
      .values({
        id: campaign.id,
        gameId: campaign.gameId,
        branch: campaign.branch,
        baseRef: campaign.baseRef,
        createdAt: campaign.createdAt,
      })
      .run();
  }));
  return campaign;
});

export function addSavePoint(store: StateStore, input: SavePointInput): SavePointRecord {
  return runSync(addSavePointEffect(store, input));
}

export const addSavePointEffect = (store: StateStore, input: SavePointInput) => Effect.gen(function* () {
  const record: SavePointRecord = {
    id: input.id ?? randomUUID(),
    campaignId: input.campaignId,
    runId: input.runId ?? null,
    triggerKind: input.triggerKind,
    label: input.label ?? null,
    commitSha: input.commitSha ?? null,
    branch: input.branch ?? null,
    baseRef: input.baseRef ?? null,
    baseSha: input.baseSha ?? null,
    worktreeDirty: input.worktreeDirty ?? false,
    committed: input.committed ?? false,
    matchedCodePercent: input.matchedCodePercent ?? null,
    reportPath: input.reportPath ?? null,
    reportChangesPath: input.reportChangesPath ?? null,
    boardSnapshotPath: input.boardSnapshotPath ?? null,
    artifactDir: input.artifactDir ?? null,
    payload: input.payload ?? {},
    createdAt: now(),
  };
  yield* immediateTransactionEffect(store.db, fromSync(() => {
    store.orm
      .insert(savePoints)
      .values({
        id: record.id,
        campaignId: record.campaignId,
        runId: record.runId,
        triggerKind: record.triggerKind,
        label: record.label,
        commitSha: record.commitSha,
        branch: record.branch,
        baseRef: record.baseRef,
        baseSha: record.baseSha,
        worktreeDirty: record.worktreeDirty,
        committed: record.committed,
        matchedCodePercent: record.matchedCodePercent,
        reportPath: record.reportPath,
        reportChangesPath: record.reportChangesPath,
        boardSnapshotPath: record.boardSnapshotPath,
        artifactDir: record.artifactDir,
        payloadJson: record.payload,
        createdAt: record.createdAt,
      })
      .onConflictDoUpdate({
        target: savePoints.id,
        set: {
          campaignId: record.campaignId,
          runId: record.runId,
          triggerKind: record.triggerKind,
          label: record.label,
          commitSha: record.commitSha,
          branch: record.branch,
          baseRef: record.baseRef,
          baseSha: record.baseSha,
          worktreeDirty: record.worktreeDirty,
          committed: record.committed,
          matchedCodePercent: record.matchedCodePercent,
          reportPath: record.reportPath,
          reportChangesPath: record.reportChangesPath,
          boardSnapshotPath: record.boardSnapshotPath,
          artifactDir: record.artifactDir,
          payloadJson: record.payload,
        },
      })
      .run();
  }));
  return record;
});

export function latestSavePoint(store: StateStore): SavePointRecord | null {
  const row = store.orm.select().from(savePoints).orderBy(desc(savePoints.createdAt)).limit(1).get();
  return row ? savePointFromRow(row) : null;
}

export function mergeSavePointPayload(store: StateStore, savePointId: string, patch: Record<string, unknown>): void {
  runSync(mergeSavePointPayloadEffect(store, savePointId, patch));
}

export const mergeSavePointPayloadEffect = (store: StateStore, savePointId: string, patch: Record<string, unknown>) =>
  fromSync(() => mergeSavePointPayloadSync(store, savePointId, patch));

function mergeSavePointPayloadSync(store: StateStore, savePointId: string, patch: Record<string, unknown>): void {
  const row = store.orm.select().from(savePoints).where(eq(savePoints.id, savePointId)).limit(1).get();
  if (!row) return;
  store.orm
    .update(savePoints)
    .set({ payloadJson: { ...row.payloadJson, ...patch } })
    .where(eq(savePoints.id, savePointId))
    .run();
}

export function latestSavePointByTrigger(store: StateStore, triggerKind: SavePointTrigger): SavePointRecord | null {
  return runSync(latestSavePointByTriggerEffect(store, triggerKind));
}

export const latestSavePointByTriggerEffect = (store: StateStore, triggerKind: SavePointTrigger) =>
  fromSync(() => latestSavePointByTriggerSync(store, triggerKind));

function latestSavePointByTriggerSync(store: StateStore, triggerKind: SavePointTrigger): SavePointRecord | null {
  const row = store.orm
    .select()
    .from(savePoints)
    .where(eq(savePoints.triggerKind, triggerKind))
    .orderBy(desc(savePoints.createdAt))
    .limit(1)
    .get();
  return row ? savePointFromRow(row) : null;
}

export function listSavePoints(store: StateStore, limit = 50): SavePointRecord[] {
  return runSync(listSavePointsEffect(store, limit));
}

export const listSavePointsEffect = (store: StateStore, limit = 50) =>
  fromSync((): SavePointRecord[] => store.orm
    .select()
    .from(savePoints)
    .orderBy(desc(savePoints.createdAt))
    .limit(Math.max(1, limit))
    .all()
    .map(savePointFromRow));
