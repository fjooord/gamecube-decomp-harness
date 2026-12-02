import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { immediateTransactionEffect, now as currentTime, type StateStore } from "@server/core/orchestrator-state";
import {
  appendGameEventEffect,
  eventSpan,
  type AppendedGameEvent,
  type JsonObject,
} from "@server/core/harness-state/events.js";
import { getDispatchStateEffect } from "@server/core/harness-state/lease.js";
import { casSyncEnvelope } from "./cas.js";
import {
  SYNC_STATUSES,
  type RecordSyncRequestedInput,
  type SyncIntake,
  type SyncObservationRefreshedPayload,
  type SyncPublication,
  type SyncPrReconciliation,
  type SyncStagingProgress,
  type SyncState,
  type SyncStatus,
  type SyncTransitionInput,
  type SyncWorkflowEventType,
} from "./types.js";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

const SyncStateRow = Schema.Struct({
  sync_id: Schema.mutableKey(Schema.String),
  game_id: Schema.mutableKey(Schema.String),
  revision: Schema.mutableKey(Schema.Number),
  status: Schema.mutableKey(Schema.String),
  trace_id: Schema.mutableKey(Schema.String),
  caused_by_event_id: Schema.mutableKey(Schema.String),
  blockers_json: Schema.mutableKey(Schema.String),
  created_at: Schema.mutableKey(Schema.String),
  updated_at: Schema.mutableKey(Schema.String),
  latest_event_sequence: Schema.mutableKey(Schema.Number),
  intake_json: Schema.mutableKey(Schema.String),
  staging_json: Schema.mutableKey(Schema.NullOr(Schema.String)),
  pr_reconciliation_json: Schema.mutableKey(Schema.String),
  publication_json: Schema.mutableKey(Schema.NullOr(Schema.String)),
  blocked_origin_status: Schema.mutableKey(Schema.NullOr(Schema.String)),
  validation_evidence_json: Schema.mutableKey(Schema.NullOr(Schema.String)),
  resolved_conflict_paths_json: Schema.mutableKey(Schema.String)
})
type SyncStateRow = typeof SyncStateRow.Type

const TERMINAL_SYNC_STATUSES = new Set<SyncStatus>(["published", "cancelled"]);

const ALLOWED_STATUS_TRANSITIONS: Readonly<Record<SyncStatus, readonly SyncStatus[]>> = {
  requested: ["ingesting", "cancelled"],
  ingesting: ["reconciling", "validating", "blocked", "cancelled"],
  reconciling: ["validating", "blocked", "cancelled"],
  validating: ["validated", "blocked", "cancelled"],
  validated: ["validating", "publishing", "blocked", "cancelled"],
  publishing: ["published", "blocked"],
  published: [],
  blocked: ["ingesting", "reconciling", "validating", "validated", "publishing", "cancelled"],
  cancelled: [],
};

export class StaleSyncRevisionError extends Data.TaggedError("StaleSyncRevisionError")<{
  readonly syncId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;
  readonly message: string;
}> {}

export const staleSyncRevision = (syncId: string, expectedRevision: number, actualRevision: number) =>
  new StaleSyncRevisionError({
    syncId,
    expectedRevision,
    actualRevision,
    message: `Stale sync revision ${expectedRevision} for ${syncId}; current revision is ${actualRevision}`,
  });

/** A sync state rule refused the step, or the stored sync row is invalid. */
export class SyncStateError extends Data.TaggedError("SyncStateError")<{ readonly message: string; readonly cause?: unknown }> {}

const syncError = (message: string, options?: { cause: unknown }) =>
  new SyncStateError(options ? { message, cause: options.cause } : { message });

const requiredText = (value: string, label: string) => Effect.gen(function* () {
  const normalized = value.trim();
  if (!normalized) return yield* syncError(`${label} is required`);
  return normalized;
});

const parseJson = (value: string, label: string) =>
  Effect.try({ try: (): unknown => JSON.parse(value), catch: (error) => syncError(`Invalid ${label} JSON in sync_state`, { cause: error }) });

const parseObject = <T extends object>(value: string, label: string) => Effect.gen(function* () {
  const parsed = yield* parseJson(value, label);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return yield* syncError(`Invalid ${label} JSON in sync_state: expected an object`);
  }
  return parsed as T;
});

const parseNullableObject = <T extends object>(value: string | null, label: string) => Effect.gen(function* () {
  if (value === null) return null;
  return yield* parseObject<T>(value, label);
});

const parseArray = <T>(value: string, label: string) => Effect.gen(function* () {
  const parsed = yield* parseJson(value, label);
  if (!Array.isArray(parsed)) return yield* syncError(`Invalid ${label} JSON in sync_state: expected an array`);
  return parsed as T[];
});

function isSyncStatus(value: string): value is SyncStatus {
  return (SYNC_STATUSES as readonly string[]).includes(value);
}

const rowToSyncState = (row: SyncStateRow) => Effect.gen(function* () {
  if (!isSyncStatus(row.status)) return yield* syncError(`Invalid sync status in sync_state: ${row.status}`);
  const blockedOrigin = row.blocked_origin_status;
  if (blockedOrigin !== null && !isSyncStatus(blockedOrigin)) {
    return yield* syncError(`Invalid blocked origin status in sync_state: ${row.blocked_origin_status}`);
  }
  const state: SyncState = {
    sync_id: row.sync_id,
    game_id: row.game_id,
    revision: Number(row.revision),
    status: row.status,
    trace_id: row.trace_id,
    caused_by_event_id: row.caused_by_event_id,
    blockers: yield* parseArray<SyncState["blockers"][number]>(row.blockers_json, "blockers"),
    created_at: row.created_at,
    updated_at: row.updated_at,
    latest_event_sequence: Number(row.latest_event_sequence),
    intake: yield* parseObject<SyncIntake>(row.intake_json, "intake"),
    staging: yield* parseNullableObject<SyncStagingProgress>(row.staging_json, "staging"),
    pr_reconciliation: yield* parseArray<SyncPrReconciliation>(row.pr_reconciliation_json, "pr_reconciliation"),
    publication: yield* parseNullableObject<SyncPublication>(row.publication_json, "publication"),
    blocked_origin_status: blockedOrigin,
    validation_evidence: yield* parseNullableObject<JsonObject>(row.validation_evidence_json, "validation_evidence"),
    resolved_conflict_paths: yield* parseArray<string>(row.resolved_conflict_paths_json, "resolved_conflict_paths"),
  };
  return state;
});

function selectSync(db: Database, syncId: string): SyncStateRow | null {
  return (db.query("SELECT * FROM sync_state WHERE sync_id = ?").get(syncId) as SyncStateRow | null) ?? null;
}

export function getSyncState(store: StateStore, syncId: string): SyncState | null {
  return runSync(getSyncStateEffect(store, syncId));
}

export const getSyncStateEffect = (store: StateStore, syncId: string) => Effect.gen(function* () {
  const row = yield* fromSync(() => selectSync(store.db, syncId));
  return row ? yield* rowToSyncState(row) : null;
});

export function getNonTerminalSyncForGame(store: StateStore, gameId: string): SyncState | null {
  return runSync(getNonTerminalSyncForGameEffect(store, gameId));
}

export const getNonTerminalSyncForGameEffect = (store: StateStore, gameId: string) => Effect.gen(function* () {
  const rows = yield* fromSync(() => store.db
    .query(
      `SELECT * FROM sync_state
       WHERE game_id = ? AND status NOT IN ('published', 'cancelled')
       ORDER BY created_at DESC LIMIT 2`,
    )
    .all(gameId) as SyncStateRow[]);
  if (rows.length > 1) return yield* syncError(`Game ${gameId} has multiple non-terminal syncs`);
  return rows[0] ? yield* rowToSyncState(rows[0]) : null;
});

export function isTerminalSyncStatus(status: SyncStatus): boolean {
  return TERMINAL_SYNC_STATUSES.has(status);
}

export function isSyncStatusTransitionAllowed(current: SyncStatus, next: SyncStatus): boolean {
  return ALLOWED_STATUS_TRANSITIONS[current].includes(next);
}

export function assertSyncStatusTransition(current: SyncStatus, next: SyncStatus): void {
  runSync(assertSyncStatusTransitionEffect(current, next));
}

export const assertSyncStatusTransitionEffect = (current: SyncStatus, next: SyncStatus) => Effect.gen(function* () {
  if (!isSyncStatusTransitionAllowed(current, next)) {
    return yield* syncError(`Invalid sync status transition ${current} -> ${next}`);
  }
});

export function eventTypeForSyncStatus(status: SyncStatus): SyncWorkflowEventType {
  switch (status) {
    case "requested": return "sync.requested";
    case "published": return "sync.published";
    case "cancelled": return "sync.cancelled";
    default: return `sync.${status}`;
  }
}

/** Deterministic root span shared by all events caused by one action command. */
export function syncActionSpanId(commandId: string): string {
  return runSync(syncActionSpanIdEffect(commandId));
}

export const syncActionSpanIdEffect = (commandId: string) => Effect.gen(function* () {
  const digest = createHash("sha256").update(yield* requiredText(commandId, "commandId")).digest("hex");
  return `span-${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
});

const assertEventMatchesTransition = (
  current: SyncStatus,
  next: SyncStatus,
  eventType: SyncWorkflowEventType,
) => Effect.gen(function* () {
  if (eventType === "sync.observation_refreshed") {
    if (current !== "requested" || next !== "requested") {
      return yield* syncError(`sync.observation_refreshed cannot record ${current} -> ${next}`);
    }
    return;
  }
  if (eventType === "sync.staging_progressed") {
    if (current !== next) return yield* syncError(`sync.staging_progressed cannot record ${current} -> ${next}`);
    return;
  }
  if (eventType === "sync.recovered") {
    const confirmedOrphanIngest = current === "ingesting" && next === "ingesting";
    if (!confirmedOrphanIngest && (current !== "blocked" || next === "blocked" || next === "published")) {
      return yield* syncError(`sync.recovered cannot record ${current} -> ${next}`);
    }
    return;
  }
  if (eventType === "sync.reconciliation_blocked") {
    if (current !== "reconciling" || next !== "blocked") {
      return yield* syncError(`sync.reconciliation_blocked cannot record ${current} -> ${next}`);
    }
    return;
  }
  if (eventType === "sync.boundary_published") {
    if (current !== "publishing" || next !== "publishing") {
      return yield* syncError(`sync.boundary_published cannot record ${current} -> ${next}`);
    }
    return;
  }
  if (eventType === "sync.published") {
    if (current !== "publishing" || next !== "published") {
      return yield* syncError(`sync.published cannot record ${current} -> ${next}`);
    }
    return;
  }
  const expected = eventTypeForSyncStatus(next);
  if (eventType !== expected) {
    return yield* syncError(`Event ${eventType} cannot produce sync status ${next}; expected ${expected}`);
  }
  if (current === next) return yield* syncError(`${eventType} is valid only on entry to ${next}`);
});

function stringifyNullable(value: object | null): string | null {
  return value === null ? null : JSON.stringify(value);
}

function progressKind(input: SyncTransitionInput): string {
  if (typeof input.payload?.progress_kind === "string" && input.payload.progress_kind.trim()) {
    return input.payload.progress_kind;
  }
  if (input.patch.staging !== undefined) return "staging_updated";
  if (input.patch.prReconciliation !== undefined) return "pr_reconciliation_updated";
  if (input.patch.intake !== undefined) return "observation_refreshed";
  if (input.patch.publication !== undefined) return "publication_updated";
  return "workflow_progressed";
}

const uniqueStrings = (values: readonly string[]) => Effect.gen(function* () {
  const texts: string[] = [];
  for (const value of values) texts.push(yield* requiredText(value, "event payload text"));
  return [...new Set(texts)];
});

const blockerRecoveryChoices = (blockers: SyncState["blockers"]) => Effect.gen(function* () {
  return yield* uniqueStrings(blockers.flatMap((blocker) => {
    if (!blocker.recoverable) return [];
    if (blocker.code === "conflict_needs_operator") return ["resolve_conflict"];
    if (blocker.code === "upstream_moved_after_validation") return ["resume", "cancel"];
    if (blocker.code.startsWith("publication_") || blocker.code === "pr_push_failed") return ["resume"];
    return ["resume", "discard"];
  }));
});

const blockerSourceIdentities = (
  blockers: SyncState["blockers"],
) => Effect.gen(function* () {
  const identities = new Map<string, { source_kind: string; source_id: string }>();
  for (const blocker of blockers) {
    const sourceKind = yield* requiredText(blocker.source_kind, "blocker source_kind");
    const sourceId = yield* requiredText(blocker.source_id, "blocker source_id");
    identities.set(JSON.stringify([sourceKind, sourceId]), {
      source_kind: sourceKind,
      source_id: sourceId,
    });
  }
  return [...identities.values()];
});

const blockerPayload = (blockers: SyncState["blockers"]) => Effect.gen(function* () {
  const payload: JsonObject = {
    blocker_codes: yield* uniqueStrings(blockers.map((blocker) => blocker.code)),
    source_identities: yield* blockerSourceIdentities(blockers),
    recovery_choices: yield* blockerRecoveryChoices(blockers),
  };
  return payload;
});

const durableStagingStage = (sync: SyncState) => Effect.gen(function* () {
  const staging = sync.staging;
  if (!staging) return yield* syncError("sync.staging_progressed requires accepted staging state");
  if (staging.last_durable_stage) return staging.last_durable_stage;
  if (staging.validation_evidence) return "validated";
  if (sync.pr_reconciliation.length > 0 || (staging.pr_workspaces?.length ?? 0) > 0) {
    return "pr_series_reconciled";
  }
  return "workspace_created";
});

function prSeriesReconciliationSummary(sync: SyncState): JsonObject {
  const count = (result: SyncPrReconciliation["result"]): number =>
    sync.pr_reconciliation.filter((entry) => entry.result === result).length;
  return {
    series_total: sync.pr_reconciliation.length,
    clean: count("clean"),
    auto_resolved: count("auto_resolved"),
    needs_operator: count("needs_operator"),
    pushed: sync.pr_reconciliation.filter((entry) => entry.pushed).length,
  };
}

const acceptedHarnessHead = (db: Database, sync: SyncState) => Effect.gen(function* () {
  const harness = yield* getHarnessStateEffect(db, sync.game_id);
  return yield* requiredText(harness?.source.head ?? "", "harness source head");
});

const canonicalSyncEventPayload = (
  db: Database,
  current: SyncState,
  next: SyncState,
  eventType: SyncWorkflowEventType,
  input: SyncTransitionInput,
) => Effect.gen(function* () {
  // Each payload is a JsonObject; the annotation keeps the branches from widening into one union.
  const json = (value: JsonObject): JsonObject => value;
  const supplied = input.payload ?? {};
  const transition = { from_status: current.status, to_status: next.status };
  if (eventType === "sync.observation_refreshed") {
    return json({
      prior_upstream_revision: current.intake.upstream_to,
      observed_upstream_revision: next.intake.upstream_to,
      merged_pr_ids: next.intake.merged_pr_ids,
      corpus_batch_ids: next.intake.corpus_batch_ids,
      knowledge_only: next.intake.knowledge_only,
      observation_source_identity: yield* requiredText(
        String(supplied.observation_source_identity ?? ""),
        "observation_source_identity",
      ),
      state_revision: current.revision + 1,
    });
  }
  if (eventType === "sync.staging_progressed") {
    const staging = next.staging;
    if (!staging) return yield* syncError("sync.staging_progressed requires accepted staging state");
    return json({
      staging_workspace_id: yield* requiredText(staging.workspace_id, "staging.workspace_id"),
      durable_stage: yield* durableStagingStage(next),
      commits_behind: staging.commits_behind,
      minor_conflicts_resolved: staging.minor_conflicts_resolved,
      conflicts_awaiting_operator: staging.conflicts_awaiting_operator,
      pr_series_reconciliation_summary: prSeriesReconciliationSummary(next),
      state_revision: current.revision + 1,
      progress_kind: progressKind(input),
    });
  }
  if (eventType === "sync.reconciliation_blocked") {
    const durableIdentities = next.staging?.conflicting_paths ?? [];
    const conflictIdentities = durableIdentities.length > 0
      ? yield* stringArray(durableIdentities, "staging.conflicting_paths")
      : yield* stringArray(supplied.conflict_identities, "conflict_identities");
    return json({
      ...transition,
      conflict_identities: conflictIdentities,
      conflicts_awaiting_operator: next.staging?.conflicts_awaiting_operator ?? 0,
    });
  }
  if (eventType === "sync.cancelled") {
    const untouchedHarnessHead = yield* acceptedHarnessHead(db, current);
    if (input.eventType !== "sync.recovered") {
      if (supplied.untouched_harness_head !== untouchedHarnessHead) {
        return yield* syncError(`sync.cancelled untouched_harness_head does not match harness ${current.game_id}`);
      }
      if (supplied.discarded_staging_workspace_id !== (current.staging?.workspace_id ?? null)) {
        return yield* syncError("sync.cancelled discarded workspace must match current staging state");
      }
    }
    return json({
      ...transition,
      discarded_staging_workspace_id: current.staging?.workspace_id ?? null,
      untouched_harness_head: untouchedHarnessHead,
      untouched_submodule_heads: supplied.untouched_submodule_heads as JsonObject[],
    });
  }
  if (eventType === "sync.boundary_published") {
    if (!next.publication) return yield* syncError("sync.boundary_published requires publication state");
    if (!next.validation_evidence) return yield* syncError("sync.boundary_published requires durable validation evidence");
    return json({
      upstream_revision: next.intake.upstream_to,
      knowledge_intake: next.publication.knowledge_intake,
      validation_evidence: next.validation_evidence,
    });
  }
  if (eventType === "sync.recovered") {
    return json({
      ...transition,
      staging_preserved: supplied.staging_preserved as boolean,
      staging_discarded: supplied.staging_discarded as boolean,
      resume_stage: supplied.resume_stage as string,
      recovery_reason: yield* requiredText(String(supplied.recovery_reason ?? ""), "recovery_reason"),
    });
  }
  if (eventType === "sync.validated") {
    if (!next.validation_evidence) return yield* syncError("sync.validated requires durable validation evidence");
    return json({ ...transition, validation_evidence: next.validation_evidence });
  }
  if (eventType === "sync.blocked") return json({ ...transition, ...(yield* blockerPayload(next.blockers)) });
  if (
    eventType === "sync.ingesting" ||
    eventType === "sync.reconciling" ||
    eventType === "sync.validating" ||
    eventType === "sync.publishing" ||
    eventType === "sync.published"
  ) {
    return json(transition);
  }
  return yield* syncError(`Event ${eventType} has no transition payload builder`);
});

function canonicalJson(value: unknown): string {
  const sort = (child: unknown): unknown => {
    if (Array.isArray(child)) return child.map(sort);
    if (!child || typeof child !== "object") return child;
    return Object.fromEntries(
      Object.entries(child as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, sort(nested)]),
    );
  };
  return JSON.stringify(sort(value));
}

function resolvedPathsFromStaging(staging: SyncStagingProgress | null): string[] {
  if (!staging) return [];
  const paths = new Set(staging.auto_resolved_paths ?? []);
  for (const workspace of staging.pr_workspaces ?? []) {
    for (const path of workspace.auto_resolved_paths ?? []) paths.add(`${workspace.branch}:${path}`);
  }
  return [...paths];
}

const payloadObject = (payload: JsonObject | undefined, eventType: string) => Effect.gen(function* () {
  if (!payload) return yield* syncError(`Event ${eventType} requires a payload`);
  return payload;
});

const stringArray = (value: unknown, label: string) => Effect.gen(function* () {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    return yield* syncError(`${label} must be an array of nonblank strings`);
  }
  return value as string[];
});

const assertSubmodulePointers = (value: unknown, label: string) => Effect.gen(function* () {
  if (!Array.isArray(value)) return yield* syncError(`${label} must be an array`);
  const paths = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return yield* syncError(`${label} entries must be objects`);
    const pointer = raw as Record<string, unknown>;
    const path = yield* requiredText(String(pointer.path ?? ""), `${label}.path`);
    yield* requiredText(String(pointer.gitlink_head ?? ""), `${label}.gitlink_head`);
    yield* requiredText(String(pointer.checked_out_head ?? ""), `${label}.checked_out_head`);
    if (paths.has(path)) return yield* syncError(`${label} contains duplicate path ${path}`);
    paths.add(path);
  }
});

const assertSemanticEventPayload = (
  db: Database,
  current: SyncState,
  next: SyncState,
  eventType: SyncWorkflowEventType,
  payload: JsonObject | undefined,
) => Effect.gen(function* () {
  if (eventType === "sync.observation_refreshed") {
    const value = yield* payloadObject(payload, eventType);
    if (value.prior_upstream_revision !== current.intake.upstream_to) {
      return yield* syncError("sync.observation_refreshed prior revision must match durable intake");
    }
    if (value.observed_upstream_revision !== next.intake.upstream_to) {
      return yield* syncError("sync.observation_refreshed observed revision must match accepted intake");
    }
    if (canonicalJson(value.merged_pr_ids) !== canonicalJson(next.intake.merged_pr_ids)) {
      return yield* syncError("sync.observation_refreshed merged PR ids must match accepted intake");
    }
    if (canonicalJson(value.corpus_batch_ids) !== canonicalJson(next.intake.corpus_batch_ids)) {
      return yield* syncError("sync.observation_refreshed corpus batch ids must match accepted intake");
    }
    if (value.knowledge_only !== next.intake.knowledge_only) {
      return yield* syncError("sync.observation_refreshed knowledge-only flag must match accepted intake");
    }
    yield* requiredText(String(value.observation_source_identity ?? ""), "observation_source_identity");
    if (value.state_revision !== current.revision + 1) {
      return yield* syncError("sync.observation_refreshed state revision must equal the next accepted revision");
    }
    return;
  }
  if (eventType === "sync.staging_progressed") {
    const value = yield* payloadObject(payload, eventType);
    const staging = next.staging;
    if (!staging) return yield* syncError("sync.staging_progressed requires accepted staging state");
    if (value.staging_workspace_id !== staging.workspace_id) {
      return yield* syncError("sync.staging_progressed workspace must match accepted staging state");
    }
    if (value.durable_stage !== (yield* durableStagingStage(next))) {
      return yield* syncError("sync.staging_progressed durable stage must match accepted staging state");
    }
    for (const [field, accepted] of [
      ["commits_behind", staging.commits_behind],
      ["minor_conflicts_resolved", staging.minor_conflicts_resolved],
      ["conflicts_awaiting_operator", staging.conflicts_awaiting_operator],
      ["state_revision", current.revision + 1],
    ] as const) {
      if (!Number.isInteger(value[field]) || value[field] !== accepted) {
        return yield* syncError(`sync.staging_progressed ${field} must match accepted staging state`);
      }
    }
    if (canonicalJson(value.pr_series_reconciliation_summary) !== canonicalJson(prSeriesReconciliationSummary(next))) {
      return yield* syncError("sync.staging_progressed PR-series summary must match accepted reconciliation state");
    }
    yield* requiredText(String(value.progress_kind ?? ""), "progress_kind");
    return;
  }
  if (eventType === "sync.blocked") {
    const value = yield* payloadObject(payload, eventType);
    const accepted = yield* blockerPayload(next.blockers);
    if (canonicalJson(value.blocker_codes) !== canonicalJson(accepted.blocker_codes)) {
      return yield* syncError("sync.blocked blocker codes must match accepted blockers");
    }
    if (canonicalJson(value.source_identities) !== canonicalJson(accepted.source_identities)) {
      return yield* syncError("sync.blocked source identities must match accepted blockers");
    }
    if (canonicalJson(value.recovery_choices) !== canonicalJson(accepted.recovery_choices)) {
      return yield* syncError("sync.blocked recovery choices must match accepted blockers");
    }
    return;
  }
  if (eventType === "sync.reconciliation_blocked") {
    const value = yield* payloadObject(payload, eventType);
    const identities = yield* stringArray(value.conflict_identities, "conflict_identities");
    if (identities.length === 0) return yield* syncError("sync.reconciliation_blocked requires conflict identities");
    if (!Number.isInteger(value.conflicts_awaiting_operator) || Number(value.conflicts_awaiting_operator) < 1) {
      return yield* syncError("sync.reconciliation_blocked requires a positive conflicts_awaiting_operator count");
    }
    if (next.staging?.conflicts_awaiting_operator !== value.conflicts_awaiting_operator) {
      return yield* syncError("sync.reconciliation_blocked conflict count must match staging state");
    }
    return;
  }
  if (eventType === "sync.recovered") {
    const value = yield* payloadObject(payload, eventType);
    if (current.status === "ingesting" && next.status === "ingesting") {
      if (
        value.recovery_path !== "confirmed_orphan" ||
        value.process_liveness !== "not_live" ||
        value.lease_staleness !== "stale" ||
        value.resume_stage !== "ingesting" ||
        value.staging_preserved !== true ||
        value.staging_discarded !== false
      ) {
        return yield* syncError("Confirmed orphan ingest recovery requires stale-lease and not-live process evidence");
      }
      yield* requiredText(String(value.recovery_reason ?? ""), "recovery_reason");
      if (canonicalJson(next.staging) !== canonicalJson(current.staging)) {
        return yield* syncError("Confirmed orphan ingest recovery cannot replace staging state");
      }
      return;
    }
    if (typeof value.staging_preserved !== "boolean" || typeof value.staging_discarded !== "boolean") {
      return yield* syncError("sync.recovered requires staging_preserved and staging_discarded booleans");
    }
    if (value.staging_preserved === value.staging_discarded) {
      return yield* syncError("sync.recovered must preserve or discard staging, but not both");
    }
    yield* requiredText(String(value.recovery_reason ?? ""), "recovery_reason");
    if (value.staging_discarded) {
      if (next.status !== "cancelled" || value.resume_stage !== null || next.staging !== null) {
        return yield* syncError("Discarded sync recovery must cancel with a null resume_stage");
      }
      yield* assertSubmodulePointers(value.untouched_submodule_heads, "untouched_submodule_heads");
    } else {
      if (value.resume_stage !== next.status) {
        return yield* syncError(`Preserved sync recovery resume_stage must equal ${next.status}`);
      }
      if (canonicalJson(next.staging) !== canonicalJson(current.staging)) {
        return yield* syncError("Preserved sync recovery cannot replace staging state");
      }
    }
    return;
  }
  if (eventType === "sync.cancelled") {
    const value = yield* payloadObject(payload, eventType);
    if (value.discarded_staging_workspace_id !== null) {
      yield* requiredText(String(value.discarded_staging_workspace_id ?? ""), "discarded_staging_workspace_id");
    }
    if (value.discarded_staging_workspace_id !== (current.staging?.workspace_id ?? null)) {
      return yield* syncError("sync.cancelled discarded workspace must match current staging state");
    }
    const untouchedHead = yield* requiredText(String(value.untouched_harness_head ?? ""), "untouched_harness_head");
    yield* assertSubmodulePointers(value.untouched_submodule_heads, "untouched_submodule_heads");
    if ((yield* acceptedHarnessHead(db, current)) !== untouchedHead) {
      return yield* syncError("sync.cancelled untouched head does not match harness");
    }
    return;
  }
  if (eventType === "sync.boundary_published") {
    const value = yield* payloadObject(payload, eventType);
    yield* requiredText(String(value.upstream_revision ?? ""), "upstream_revision");
    if (!value.knowledge_intake || typeof value.knowledge_intake !== "object" || Array.isArray(value.knowledge_intake)) {
      return yield* syncError("sync.boundary_published requires knowledge_intake");
    }
    if (!value.validation_evidence || typeof value.validation_evidence !== "object" || Array.isArray(value.validation_evidence)) {
      return yield* syncError("sync.boundary_published requires validation_evidence");
    }
    if (!next.publication) return yield* syncError("sync.boundary_published requires publication state");
    if (value.upstream_revision !== next.intake.upstream_to) {
      return yield* syncError("sync.boundary_published upstream revision must match intake");
    }
    if (canonicalJson(value.knowledge_intake) !== canonicalJson(next.publication.knowledge_intake)) {
      return yield* syncError("sync.boundary_published knowledge intake must match publication state");
    }
    if (canonicalJson(value.validation_evidence) !== canonicalJson(next.validation_evidence)) {
      return yield* syncError("sync.boundary_published validation evidence must match durable validation state");
    }
    if (current.publication !== null) {
      return yield* syncError("sync.boundary_published cannot replace an existing publication state");
    }
    return;
  }
  if (eventType === "sync.published") {
    if (!current.publication || canonicalJson(next.publication) !== canonicalJson(current.publication)) {
      return yield* syncError("sync.published requires the durable publication state from sync.boundary_published");
    }
    if (next.pr_reconciliation.some((entry) => !entry.pushed)) {
      return yield* syncError("sync.published requires every reconciled PR series push to be complete");
    }
    const pushRows = yield* fromSync(() => db
      .query("SELECT series_id, branch, status FROM sync_push_records WHERE sync_id = ? ORDER BY series_id")
      .all(current.sync_id) as Array<{ series_id: string; branch: string; status: string }>);
    if (pushRows.length !== next.pr_reconciliation.length) {
      return yield* syncError("sync.published requires one durable push record per reconciled PR series");
    }
    const pushesBySeries = new Map(pushRows.map((row) => [row.series_id, row]));
    for (const reconciliation of next.pr_reconciliation) {
      const push = pushesBySeries.get(reconciliation.series_id);
      if (!push || push.branch !== reconciliation.branch || push.status !== "pushed") {
        return yield* syncError(`sync.published requires a durable pushed record for ${reconciliation.series_id}`);
      }
    }
  }
});

const assertStateInvariants = (current: SyncState, next: SyncState, eventType: SyncWorkflowEventType) => Effect.gen(function* () {
  if (
    current.status !== "requested" &&
    canonicalJson(next.intake) !== canonicalJson(current.intake)
  ) {
    // A stale validated candidate extending onto a newly observed upstream
    // tip may retarget exactly intake.upstream_to, only while reconciling,
    // and only to the tip durably recorded as staging.observed_upstream.
    const onlyUpstreamToChanged = canonicalJson({ ...next.intake, upstream_to: current.intake.upstream_to }) ===
      canonicalJson(current.intake);
    const staleCandidateExtension = onlyUpstreamToChanged &&
      current.status === "reconciling" &&
      next.status === "reconciling" &&
      next.intake.upstream_to === next.staging?.observed_upstream;
    if (!staleCandidateExtension) {
      return yield* syncError(`Sync ${current.sync_id} intake is immutable after start`);
    }
  }
  if (next.intake.knowledge_only) {
    if (next.staging !== null) return yield* syncError(`Knowledge-only sync ${current.sync_id} cannot have staging`);
    if (next.pr_reconciliation.length > 0) {
      return yield* syncError(`Knowledge-only sync ${current.sync_id} cannot reconcile PR branches`);
    }
    if (current.status === "ingesting" && next.status === "reconciling") {
      return yield* syncError(`Knowledge-only sync ${current.sync_id} must skip reconciliation`);
    }
  } else {
    if (current.status === "ingesting" && next.status === "validating") {
      return yield* syncError(`Source-moving sync ${current.sync_id} must reconcile before validation`);
    }
    if (["reconciling", "validating", "validated", "publishing", "published"].includes(next.status) && !next.staging) {
      return yield* syncError(`Source-moving sync ${current.sync_id} requires staging while ${next.status}`);
    }
  }
  if (next.status === "cancelled" && next.staging !== null) {
    return yield* syncError(`Cancelled sync ${current.sync_id} must discard staging state`);
  }
  if (next.status === "blocked" && current.staging && next.staging?.workspace_id !== current.staging.workspace_id) {
    return yield* syncError(`Blocked sync ${current.sync_id} must preserve its staging workspace`);
  }
  if (!["publishing", "blocked", "published"].includes(next.status) && next.publication !== null) {
    return yield* syncError(`Sync ${current.sync_id} publication is valid only after publishing starts`);
  }
  if (
    current.publication === null &&
    next.publication !== null &&
    eventType !== "sync.boundary_published"
  ) {
    return yield* syncError(`Sync ${current.sync_id} publication must begin with sync.boundary_published`);
  }
  if (current.publication !== null && canonicalJson(next.publication) !== canonicalJson(current.publication)) {
    return yield* syncError(`Sync ${current.sync_id} publication is immutable after sync.boundary_published`);
  }
  if (next.status === "published") {
    if (!next.publication) return yield* syncError(`Published sync ${current.sync_id} requires a publication record`);
    if (!next.publication.knowledge_intake || typeof next.publication.knowledge_intake !== "object") {
      return yield* syncError(`Published sync ${current.sync_id} requires a knowledge intake result`);
    }
    if (next.intake.knowledge_only) {
      if (next.publication.remote_application_id !== undefined) {
        return yield* syncError(`Knowledge-only sync ${current.sync_id} cannot publish a remote application`);
      }
      if (next.publication.prior_head !== next.publication.new_head) {
        return yield* syncError(`Knowledge-only sync ${current.sync_id} cannot advance the source head`);
      }
    } else if (!next.publication.remote_application_id?.trim()) {
      return yield* syncError(`Source-moving sync ${current.sync_id} requires a remote application id`);
    }
  }
  if (current.status === "blocked" && next.status !== "blocked") {
    if (next.blockers.length > 0) return yield* syncError(`Sync ${current.sync_id} must clear blockers before resuming`);
    if (
      eventType !== "sync.recovered" &&
      eventType !== "sync.cancelled" &&
      !(next.status === "reconciling" && eventType === "sync.reconciling")
    ) {
      return yield* syncError(`Blocked sync ${current.sync_id} must resume through sync.recovered`);
    }
  }
});

export function getSyncBlockedOriginStatus(db: Database, sync: SyncState): SyncStatus | null {
  return runSync(getSyncBlockedOriginStatusEffect(db, sync));
}

export const getSyncBlockedOriginStatusEffect = (db: Database, sync: SyncState) => Effect.gen(function* () {
  void db;
  if (sync.status !== "blocked") return null;
  if (!sync.blocked_origin_status) return yield* syncError(`Sync ${sync.sync_id} has no durable blocked origin`);
  return sync.blocked_origin_status;
});

export function transitionSync(store: StateStore, syncId: string, input: SyncTransitionInput): SyncState {
  return runSync(transitionSyncEffect(store, syncId, input));
}

/** One sync transition in one BEGIN IMMEDIATE transaction (it joins an open one), as `transitionSync` ran it. */
export const transitionSyncEffect = (store: StateStore, syncId: string, input: SyncTransitionInput) =>
  immediateTransactionEffect(store.db, Effect.gen(function* () {
    const currentRow = yield* fromSync(() => selectSync(store.db, syncId));
    if (!currentRow) return yield* syncError(`Sync not found: ${syncId}`);
    const current = yield* rowToSyncState(currentRow);
    if (input.correlationId !== syncId) return yield* syncError(`Sync event correlation_id must equal sync id ${syncId}`);
    if (current.revision !== input.expectedRevision) {
      return yield* staleSyncRevision(syncId, input.expectedRevision, current.revision);
    }
    if (isTerminalSyncStatus(current.status)) {
      return yield* syncError(`Sync ${syncId} is terminal in ${current.status}`);
    }
    const nextStatus = input.patch.status ?? current.status;
    // Observation may refresh a still-requested envelope and a queued request
    // may be cancelled before acquisition. Starting and every mutation after
    // start are fenced by the active sync lease in this same transaction.
    if (nextStatus === "ingesting" || current.status !== "requested") {
      const lease = (yield* getDispatchStateEffect(store, current.game_id))?.active_workflow;
      if (
        !lease ||
        lease.kind !== "sync" ||
        lease.workflow_id !== current.sync_id ||
        lease.status !== "active"
      ) {
        return yield* syncError(`Sync ${syncId} requires its matching active dispatch lease`);
      }
    }
    if (nextStatus !== current.status) yield* assertSyncStatusTransitionEffect(current.status, nextStatus);
    const blockedOrigin = yield* getSyncBlockedOriginStatusEffect(store.db, current);
    if (current.status === "blocked" && nextStatus === "cancelled" && blockedOrigin === "publishing") {
      return yield* syncError(`Sync ${syncId} cannot be cancelled after publishing has started`);
    }
    const requestedEventType = input.eventType ?? (
      nextStatus === current.status
        ? current.status === "requested" && input.patch.intake !== undefined
          ? "sync.observation_refreshed"
          : "sync.staging_progressed"
        : eventTypeForSyncStatus(nextStatus)
    );
    const eventType = nextStatus === "cancelled" && requestedEventType === "sync.recovered"
      ? "sync.cancelled"
      : requestedEventType;
    yield* assertEventMatchesTransition(current.status, nextStatus, eventType);
    if (
      current.status === "requested" && nextStatus === "ingesting" &&
      input.actor !== "operator" && !(input.actor === "guardian" && input.causationId?.startsWith("event-"))
    ) {
      return yield* syncError(`Sync ${syncId} can start only through an operator action or its guardian-settled handoff`);
    }
    if (
      (eventType === "sync.cancelled" ||
        eventType === "sync.recovered" ||
        (current.status === "validated" && nextStatus === "publishing") ||
        (current.status === "blocked" && nextStatus === "reconciling" && eventType === "sync.reconciling")) &&
      input.actor !== "operator"
    ) {
      return yield* syncError(`Event ${eventType} is operator-only`);
    }
    const nextBlockers = input.patch.blockers ?? current.blockers;
    if (nextStatus === "blocked" && nextBlockers.length === 0) {
      return yield* syncError(`Sync ${syncId} cannot enter blocked without a blocker`);
    }
    const nextStaging = input.patch.staging === undefined ? current.staging : input.patch.staging;
    const next: SyncState = {
      ...current,
      status: nextStatus,
      blockers: nextBlockers,
      intake: input.patch.intake ?? current.intake,
      staging: nextStaging,
      pr_reconciliation: input.patch.prReconciliation ?? current.pr_reconciliation,
      publication: input.patch.publication === undefined ? current.publication : input.patch.publication,
      blocked_origin_status: nextStatus === "blocked"
        ? current.status === "blocked" ? current.blocked_origin_status : current.status
        : null,
      validation_evidence: input.patch.validationEvidence === undefined
        ? input.payload?.validation_evidence && typeof input.payload.validation_evidence === "object" &&
            !Array.isArray(input.payload.validation_evidence)
          ? input.payload.validation_evidence as JsonObject
          : current.validation_evidence
        : input.patch.validationEvidence,
      resolved_conflict_paths: [...new Set([
        ...current.resolved_conflict_paths,
        ...(input.patch.resolvedConflictPaths ?? []),
        ...resolvedPathsFromStaging(nextStaging),
      ])].sort(),
    };
    yield* assertIntake(next.intake);
    if (
      eventType === "sync.recovered" &&
      next.status !== "cancelled" &&
      !(current.status === "ingesting" && next.status === "ingesting")
    ) {
      // Extending a stale validated candidate onto a newly observed upstream
      // tip legitimately steps one stage back: staging must re-reconcile
      // before validation re-runs.
      const staleCandidateExtension = blockedOrigin === "validated" &&
        current.blockers.some((blocker) => blocker.code === "upstream_moved_after_validation") &&
        (next.status === "reconciling" || next.status === "validating");
      // A sync blocked out of validating with nothing durable staged can only
      // restart at reconciling, where staging is re-derived from scratch.
      const bareStagingRestart = blockedOrigin === "validating" &&
        !current.staging &&
        next.status === "reconciling";
      const allowedRecoveryStatus = blockedOrigin === "validated" && next.status === "validating"
        ? "validating"
        : blockedOrigin;
      if (!staleCandidateExtension && !bareStagingRestart && next.status !== allowedRecoveryStatus) {
        return yield* syncError(
          `Sync ${syncId} must recover to its last durable stage ${blockedOrigin ?? "unknown"}, not ${next.status}`,
        );
      }
    }
    yield* assertStateInvariants(current, next, eventType);
    if (requestedEventType === "sync.recovered") {
      yield* assertSemanticEventPayload(store.db, current, next, requestedEventType, input.payload);
    }
    const eventPayload = yield* canonicalSyncEventPayload(store.db, current, next, eventType, input);
    if (eventType !== "sync.recovered") {
      yield* assertSemanticEventPayload(store.db, current, next, eventType, eventPayload);
    }

    const at = input.occurredAt ?? currentTime();
    const event = yield* appendGameEventEffect(store.db, {
      eventType,
      gameId: current.game_id,
      subjectKind: "sync_workflow",
      subjectId: syncId,
      correlationId: yield* requiredText(input.correlationId, "correlationId"),
      causationId: yield* requiredText(input.causationId ?? input.commandId, "causationId"),
      traceId: current.trace_id,
      ...eventSpan(input.parentSpanId ?? input.spanId ?? (yield* syncActionSpanIdEffect(input.commandId))),
      actor: input.actor,
      occurredAt: at,
      payload: eventPayload,
    });
    const accepted = yield* fromSync(() => casSyncEnvelope(store.db, {
      blockersJson: JSON.stringify(nextBlockers),
      blockedOriginStatus: next.blocked_origin_status,
      eventId: event.eventId,
      eventSequence: event.sequence,
      expectedRevision: current.revision,
      intakeJson: JSON.stringify(next.intake),
      prReconciliationJson: JSON.stringify(next.pr_reconciliation),
      publicationJson: stringifyNullable(next.publication),
      stagingJson: stringifyNullable(next.staging),
      status: nextStatus,
      syncId,
      updatedAt: at,
      validationEvidenceJson: stringifyNullable(next.validation_evidence),
      resolvedConflictPathsJson: JSON.stringify(next.resolved_conflict_paths),
    }));
    if (!accepted) {
      const latest = yield* getSyncStateEffect(store, syncId);
      return yield* staleSyncRevision(syncId, current.revision, latest?.revision ?? -1);
    }
    const saved = yield* fromSync(() => selectSync(store.db, syncId));
    if (!saved) return yield* syncError(`Sync disappeared after transition: ${syncId}`);
    return yield* rowToSyncState(saved);
  }));

const assertIntake = (intake: SyncIntake) => Effect.gen(function* () {
  yield* requiredText(intake.upstream_from, "intake.upstream_from");
  yield* requiredText(intake.upstream_to, "intake.upstream_to");
  yield* stringArray(intake.merged_pr_ids, "intake.merged_pr_ids");
  yield* stringArray(intake.corpus_batch_ids, "intake.corpus_batch_ids");
  if (typeof intake.knowledge_only !== "boolean") return yield* syncError("intake.knowledge_only must be boolean");
  const knowledgeOnly = intake.upstream_from === intake.upstream_to;
  if (intake.knowledge_only !== knowledgeOnly) {
    return yield* syncError("intake.knowledge_only must be true exactly when upstream_from equals upstream_to");
  }
});

// SyncDiscordEventInput stays a TypeScript type: it intersects `| { eventType: "sync.discord_refresh_requested"; payload: Record<never, never> } | { eventType: "sync.discord_refresh_completed"; payload: { ok: boolean; detail: string; duration_ms: number; messages_pulled: number | null; }; }`, which is not a struct of this file.
type SyncDiscordEventInput = {
  syncId: string;
  commandId: string;
  actor?: "operator" | "runner";
  spanId?: string;
  parentSpanId?: string;
  occurredAt?: string;
} & (
  | { eventType: "sync.discord_refresh_requested"; payload: Record<never, never> }
  | {
      eventType: "sync.discord_refresh_completed";
      payload: {
        ok: boolean;
        detail: string;
        duration_ms: number;
        messages_pulled: number | null;
      };
    }
);

/** Appends a Discord intake fact without revising the sync state envelope. */
export function appendSyncDiscordEvent(
  store: StateStore,
  input: SyncDiscordEventInput,
): AppendedGameEvent {
  return runSync(appendSyncDiscordEventEffect(store, input));
}

export const appendSyncDiscordEventEffect = (store: StateStore, input: SyncDiscordEventInput) =>
  immediateTransactionEffect(store.db, Effect.gen(function* () {
    const sync = yield* getSyncStateEffect(store, yield* requiredText(input.syncId, "syncId"));
    if (!sync) return yield* syncError(`Sync not found: ${input.syncId}`);
    return yield* appendGameEventEffect(store.db, {
      eventType: input.eventType,
      gameId: sync.game_id,
      subjectKind: "sync_workflow",
      subjectId: sync.sync_id,
      correlationId: sync.sync_id,
      causationId: yield* requiredText(input.commandId, "commandId"),
      traceId: sync.trace_id,
      ...eventSpan(input.parentSpanId ?? input.spanId ?? (yield* syncActionSpanIdEffect(input.commandId))),
      actor: input.actor ?? "operator",
      occurredAt: input.occurredAt ?? currentTime(),
      payload: input.payload,
    });
  }));

function requestedPayload(intake: SyncIntake): JsonObject {
  return {
    upstream_from: intake.upstream_from,
    upstream_to: intake.upstream_to,
    merged_pr_ids: intake.merged_pr_ids,
    corpus_batch_ids: intake.corpus_batch_ids,
    knowledge_only: intake.knowledge_only,
  };
}

const observationRefreshedPayload = (
  current: SyncState,
  intake: SyncIntake,
  observationSourceIdentity: string,
) => Effect.gen(function* () {
  return {
    prior_upstream_revision: current.intake.upstream_to,
    observed_upstream_revision: intake.upstream_to,
    merged_pr_ids: intake.merged_pr_ids,
    corpus_batch_ids: intake.corpus_batch_ids,
    knowledge_only: intake.knowledge_only,
    observation_source_identity: yield* requiredText(observationSourceIdentity, "observationSourceIdentity"),
    state_revision: current.revision + 1,
  };
});

// LegacySyncCreationInput stays a TypeScript type: it intersects `Omit<RecordSyncRequestedInput, "observationSourceIdentity">`, which is not a struct of this file.
type LegacySyncCreationInput = Omit<RecordSyncRequestedInput, "observationSourceIdentity"> & {
  observationSourceIdentity?: undefined;
};

/** Records observation only. It deliberately does not request or acquire the dispatch lease. */
export function recordSyncRequested(store: StateStore, input: RecordSyncRequestedInput): SyncState;
/** Compatibility for direct creation fixtures; observation refresh still requires an explicit source identity. */
export function recordSyncRequested(store: StateStore, input: LegacySyncCreationInput): SyncState;
export function recordSyncRequested(
  store: StateStore,
  input: RecordSyncRequestedInput | LegacySyncCreationInput,
): SyncState {
  return runSync(recordSyncRequestedEffect(store, input));
}

/** `recordSyncRequested` as an Effect: the same BEGIN IMMEDIATE transaction (a refresh joins it through transitionSyncEffect). */
export const recordSyncRequestedEffect = (store: StateStore, input: RecordSyncRequestedInput | LegacySyncCreationInput) =>
  immediateTransactionEffect(store.db, Effect.gen(function* () {
    const gameId = yield* requiredText(input.gameId, "gameId");
    yield* assertIntake(input.intake);
    if (!(yield* getHarnessStateEffect(store.db, gameId))?.source.head) return yield* syncError(`Harness ${gameId} has no canonical head for Sync`);
    const existing = yield* getNonTerminalSyncForGameEffect(store, gameId);
    if (existing) {
      if (input.correlationId !== existing.sync_id) {
        return yield* syncError(`Sync event correlation_id must equal sync id ${existing.sync_id}`);
      }
      if (existing.status !== "requested") {
        return yield* syncError(`Game ${gameId} already has non-terminal sync ${existing.sync_id} in ${existing.status}`);
      }
      if (input.syncId && input.syncId !== existing.sync_id) {
        return yield* syncError(`Game ${gameId} already has requested sync ${existing.sync_id}`);
      }
      return yield* transitionSyncEffect(store, existing.sync_id, {
        actor: input.actor,
        commandId: input.commandId,
        correlationId: input.correlationId,
        eventType: "sync.observation_refreshed",
        expectedRevision: existing.revision,
        occurredAt: input.occurredAt,
        patch: { intake: input.intake },
        payload: yield* observationRefreshedPayload(existing, input.intake, input.observationSourceIdentity ?? ""),
        spanId: input.spanId,
      });
    }

    const syncId = yield* requiredText(input.syncId ?? `sync-${randomUUID()}`, "syncId");
    if (input.correlationId !== syncId) return yield* syncError(`Sync event correlation_id must equal sync id ${syncId}`);
    const at = input.occurredAt ?? currentTime();
    const traceId = yield* requiredText(input.traceId ?? `trace-sync-${syncId}`, "traceId");
    const event = yield* appendGameEventEffect(store.db, {
      eventType: "sync.requested",
      gameId,
      subjectKind: "sync_workflow",
      subjectId: syncId,
      correlationId: yield* requiredText(input.correlationId, "correlationId"),
      causationId: yield* requiredText(input.commandId, "commandId"),
      traceId,
      ...eventSpan(input.spanId ?? (yield* syncActionSpanIdEffect(input.commandId))),
      actor: input.actor,
      occurredAt: at,
      payload: requestedPayload(input.intake),
    });
    yield* fromSync(() => store.db
      .query(
        `INSERT INTO sync_state (
           sync_id, game_id, revision, status, trace_id,
           caused_by_event_id, blockers_json, created_at, updated_at,
           latest_event_sequence, intake_json, staging_json,
           pr_reconciliation_json, publication_json,
           blocked_origin_status, validation_evidence_json, resolved_conflict_paths_json
         ) VALUES (?, ?, 0, 'requested', ?, ?, '[]', ?, ?, ?, ?, NULL, '[]', NULL, NULL, NULL, '[]')`,
      )
      .run(
        syncId,
        gameId,
        traceId,
        event.eventId,
        at,
        at,
        event.sequence,
        JSON.stringify(input.intake),
      ));
    const saved = yield* fromSync(() => selectSync(store.db, syncId));
    if (!saved) return yield* syncError(`Sync was not recorded: ${syncId}`);
    return yield* rowToSyncState(saved);
  }));
