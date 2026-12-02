import { Schema } from "effect"

export const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
export type JsonObject = typeof JsonObject.Type

export const GameSummary = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  displayName: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.String),
  repoRoot: Schema.mutableKey(Schema.String),
  stateDir: Schema.mutableKey(Schema.String),
  graphDbPath: Schema.mutableKey(Schema.String),
  processName: Schema.mutableKey(Schema.String),
  baseRef: Schema.mutableKey(Schema.String),
  descriptorPath: Schema.mutableKey(Schema.String),
  localOverridePath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  repoRootExists: Schema.mutableKey(Schema.Boolean),
  stateDirExists: Schema.mutableKey(Schema.Boolean),
  graphDbExists: Schema.mutableKey(Schema.Boolean)
})
export type GameSummary = typeof GameSummary.Type

export const UiConfig = Schema.Struct({
  defaultRepoRoot: Schema.mutableKey(Schema.String),
  defaultStateDir: Schema.mutableKey(Schema.String),
  defaultGraphDbPath: Schema.mutableKey(Schema.String),
  defaultGameId: Schema.mutableKey(Schema.String),
  selectedGame: Schema.mutableKey(Schema.NullOr(GameSummary)),
  availableGames: Schema.mutableKey(Schema.mutable(Schema.Array(GameSummary))),
  gameDefaults: Schema.mutableKey(Schema.NullOr(JsonObject)),
  dashboardStreamIntervalMs: Schema.mutableKey(Schema.Number),
  hotReload: Schema.mutableKey(Schema.Boolean),
  port: Schema.mutableKey(Schema.Number)
})
export type UiConfig = typeof UiConfig.Type

export const FormState = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  usePathOverrides: Schema.mutableKey(Schema.Boolean),
  repoRoot: Schema.mutableKey(Schema.String),
  stateDir: Schema.mutableKey(Schema.String),
  graphDbPath: Schema.mutableKey(Schema.String),
  processName: Schema.mutableKey(Schema.String),
  maxWorkers: Schema.mutableKey(Schema.Number),
  agentTimeoutSeconds: Schema.mutableKey(Schema.Number),
  goalValue: Schema.mutableKey(Schema.Number),
  provider: Schema.mutableKey(Schema.String),
  model: Schema.mutableKey(Schema.String),
  sandboxProfile: Schema.mutableKey(Schema.String),
  thinkingLevel: Schema.mutableKey(Schema.String),
  /** Sync knowledge-agent overrides: sent with every sync command body and
   * consumed by the sync runtime's librarian/intake subprocesses. */
  syncIngestConcurrency: Schema.mutableKey(Schema.Number),
  syncProvider: Schema.mutableKey(Schema.String),
  syncModel: Schema.mutableKey(Schema.String),
  syncThinking: Schema.mutableKey(Schema.String)
})
export type FormState = typeof FormState.Type

export const ScoreTierRowState = Schema.Literals(["in_branch", "in_upstream"])
export type ScoreTierRowState = typeof ScoreTierRowState.Type
export const ScoreTierComparisonStatus = Schema.Literals(["vs_upstream", "baseline_unavailable"])
export type ScoreTierComparisonStatus = typeof ScoreTierComparisonStatus.Type

// TODO(port:S-STRUCT) ScoreTierWin stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface ScoreTierWin extends JsonObject {
  kind?: "function" | "section";
  symbol: string;
  unit: string;
  state?: ScoreTierRowState;
  score?: number | null;
  oldScore?: number | null;
  newScore?: number | null;
  delta?: number | null;
  bytesDelta?: number | null;
}

export const ScoreTierTimelinePoint = Schema.Struct({
  savePointId: Schema.mutableKey(Schema.String),
  commitSha: Schema.mutableKey(Schema.String),
  score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  kind: Schema.mutableKey(Schema.Literals(["baseline", "epoch_finish", "pr_sync", "legacy"])),
  label: Schema.mutableKey(Schema.String),
  createdAt: Schema.mutableKey(Schema.String),
  measures: Schema.mutableKey(Schema.optionalKey(JsonObject))
})
export type ScoreTierTimelinePoint = typeof ScoreTierTimelinePoint.Type

// TODO(port:S-STRUCT) DashboardScoreTiers stays a TypeScript type: it uses ScoreTierWin, which stays a TypeScript type.
export interface DashboardScoreTiers {
  baseline: {
    score: number | null;
    anchorRevision: string | null;
    savePointId: string | null;
    measures?: JsonObject;
  };
  confirmed: {
    score: number | null;
    delta: number | null;
    savePointId: string | null;
    anchorRevision?: string | null;
    comparisonStatus?: ScoreTierComparisonStatus;
    matches: ScoreTierWin[];
    improvements: ScoreTierWin[];
    breakages: ScoreTierWin[];
  };
  tentative: {
    matches: ScoreTierWin[];
    improvements: ScoreTierWin[];
  };
  timeline: ScoreTierTimelinePoint[];
}

// TODO(port:S-STRUCT) RunConfigurationSnapshot stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface RunConfigurationSnapshot extends JsonObject {
  desired_workers?: number;
  sandbox_profile?: string;
  model?: string;
  provider?: string;
  thinking_level?: string;
  agent_timeout_seconds?: number;
}

// TODO(port:S-STRUCT) DashboardRun stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface DashboardRun extends JsonObject {
  id?: string;
  status?: string;
  inputs?: ({
    configuration_snapshot?: RunConfigurationSnapshot;
  } & JsonObject) | null;
}

// TODO(port:S-STRUCT) DashboardStatus stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface DashboardStatus extends JsonObject {
  run?: DashboardRun | null;
}

export const BoundaryStepState = Schema.Literals(["pending", "running", "done", "warning", "failed", "skipped"])
export type BoundaryStepState = typeof BoundaryStepState.Type

export const BoundaryStep = Schema.Struct({
  key: Schema.mutableKey(Schema.String),
  state: Schema.mutableKey(BoundaryStepState),
  startedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  finishedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  durationMs: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  detail: Schema.mutableKey(Schema.NullOr(Schema.String)),
  error: Schema.mutableKey(Schema.NullOr(Schema.String)),
  payload: Schema.mutableKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type BoundaryStep = typeof BoundaryStep.Type

export const BoundaryAttempt = Schema.Struct({
  attempt: Schema.mutableKey(Schema.Number),
  reconciled: Schema.mutableKey(Schema.Boolean),
  startedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  finishedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  steps: Schema.mutableKey(Schema.mutable(Schema.Array(BoundaryStep))),
  error: Schema.mutableKey(Schema.NullOr(Schema.String)),
  failedStep: Schema.mutableKey(Schema.NullOr(Schema.String)),
  artifactDir: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type BoundaryAttempt = typeof BoundaryAttempt.Type

export const BoundaryView = Schema.Struct({
  epochId: Schema.mutableKey(Schema.String),
  ordinal: Schema.mutableKey(Schema.Number),
  epochStatus: Schema.mutableKey(Schema.String),
  boundaryStatus: Schema.mutableKey(Schema.NullOr(Schema.String)),
  admittedCount: Schema.mutableKey(Schema.Number),
  finishedCount: Schema.mutableKey(Schema.Number),
  active: Schema.mutableKey(Schema.Boolean),
  attempts: Schema.mutableKey(Schema.mutable(Schema.Array(BoundaryAttempt))),
  error: Schema.mutableKey(Schema.NullOr(Schema.String)),
  retry: Schema.mutableKey(Schema.NullOr(Schema.Struct({ attemptCount: Schema.mutableKey(Schema.Number), maxAttempts: Schema.mutableKey(Schema.NullOr(Schema.Number)), nextAttemptAt: Schema.mutableKey(Schema.NullOr(Schema.String)), exhausted: Schema.mutableKey(Schema.Boolean) }))),
  savePointId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  matchedCodePercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  nextEpoch: Schema.mutableKey(Schema.NullOr(Schema.Struct({ ordinal: Schema.mutableKey(Schema.Number), admitted: Schema.mutableKey(Schema.Number) })))
})
export type BoundaryView = typeof BoundaryView.Type

export const DashboardBoundary = Schema.Struct({
  current: Schema.mutableKey(Schema.NullOr(BoundaryView)),
  recent: Schema.mutableKey(Schema.mutable(Schema.Array(BoundaryView)))
})
export type DashboardBoundary = typeof DashboardBoundary.Type

export const DashboardReadiness = Schema.Struct({
  mode: Schema.mutableKey(Schema.Union([Schema.Literal("shadow"), Schema.Literal("enforce"), Schema.String])),
  rev: Schema.mutableKey(Schema.NullOr(Schema.String)),
  unavailable: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** Every remaining target is blocked: no epoch is running until readiness changes. */
  parked: Schema.mutableKey(Schema.Boolean),
  generatedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type DashboardReadiness = typeof DashboardReadiness.Type

export const ReadinessClassRef = Schema.Struct({
  class: Schema.mutableKey(Schema.String),
  owner_unit: Schema.mutableKey(Schema.NullOr(Schema.String)),
  kind: Schema.mutableKey(Schema.String)
})
export type ReadinessClassRef = typeof ReadinessClassRef.Type

/** A work-table row for a target held back or reordered by class readiness. */
/**
 * Steering-gated games only: the function's code usually reaches 100% but the
 * steering gate could not verify it ("100% but unverified"). Claimable, never done.
 * Absent on verified rows and on games without an active steering gate.
 */
export const UnverifiedMatchFields = Schema.Struct({
  verification: Schema.mutableKey(Schema.optionalKey(Schema.Literal("unverified_match"))),
  verification_label: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  verification_match: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ base: Schema.mutableKey(Schema.NullOr(Schema.Number)), candidate: Schema.mutableKey(Schema.NullOr(Schema.Number)), real_only: Schema.mutableKey(Schema.NullOr(Schema.Number)) }))),
  /** The gate's first reasons (at most 3). */
  verification_reasons: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  verification_recorded_at: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type UnverifiedMatchFields = typeof UnverifiedMatchFields.Type

export const ReadinessTargetRow = Schema.Struct({
  ...UnverifiedMatchFields.fields,
  key: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String),
  size: Schema.mutableKey(Schema.Number),
  fuzzy: Schema.mutableKey(Schema.Number),
  readinessStatus: Schema.mutableKey(Schema.Literals(["blocked", "deferred", "would block", "would defer"])),
  blockedReason: Schema.mutableKey(Schema.String),
  unmet: Schema.mutableKey(Schema.mutable(Schema.Array(ReadinessClassRef))),
  unresolved: Schema.mutableKey(Schema.mutable(Schema.Array(ReadinessClassRef))),
  /** e.g. "waiting on: TKoopa (Enemy/Koopa, not decompiled)" */
  label: Schema.mutableKey(Schema.String)
})
export type ReadinessTargetRow = typeof ReadinessTargetRow.Type

// TODO(port:S-STRUCT) Dashboard stays a TypeScript type: it uses DashboardStatus, which stays a TypeScript type.
export interface Dashboard {
  game: GameSummary | null;
  harnessState?: JsonObject | null;
  gameWarnings?: string[];
  repoRoot: string;
  stateDir: string;
  graphDbPath?: string;
  usePathOverrides?: boolean;
  status: DashboardStatus;
  initial: JsonObject;
  current: JsonObject;
  trustedReport: JsonObject;
  checkpoint?: JsonObject | null;
  handoff?: JsonObject | null;
  runSummary: JsonObject;
  improvements: JsonObject[];
  improvedFiles: JsonObject[];
  activeFiles: JsonObject[];
  epochTargets: JsonObject[];
  /** Ordering-active games: class readiness the last admission used. */
  readiness?: DashboardReadiness;
  /** Enforce: order-gated targets held out of admission until their classes are decompiled. */
  blockedTargets?: ReadinessTargetRow[];
  /** Enforce: targets admitted after every ready target. */
  deferredTargets?: ReadinessTargetRow[];
  /** Shadow: what enforce would block (still admitted). */
  wouldBlockTargets?: ReadinessTargetRow[];
  /** Shadow: what enforce would defer (order unchanged). */
  wouldDeferTargets?: ReadinessTargetRow[];
  workerStates: JsonObject[];
  progressWorkerStates: JsonObject[];
  touchedFiles: JsonObject[];
  events: JsonObject[];
  process: JsonObject;
  campaign?: JsonObject | null;
  epochs?: JsonObject[];
  /** Closed worker states since the last epoch checkpoint vs the checkpoint interval. */
  checkpointProgress?: JsonObject | null;
  prs?: JsonObject | null;
  scoreTiers?: DashboardScoreTiers;
  boundary?: DashboardBoundary | null;
}

/** Durable knowledge-job progress nested at `Dashboard.harnessState.sync.knowledge_jobs`. */
export const DashboardSyncKnowledgeJobsSummary = Schema.Struct({
  jobs_total: Schema.mutableKey(Schema.Number),
  jobs_succeeded: Schema.mutableKey(Schema.Number),
  jobs_failed: Schema.mutableKey(Schema.Number),
  jobs_processing: Schema.mutableKey(Schema.Number),
  prs: Schema.mutableKey(Schema.suspend(() => DashboardSyncKnowledgeJobGroupSummary)),
  discord: Schema.mutableKey(Schema.suspend(() => DashboardSyncKnowledgeJobGroupSummary))
})
export type DashboardSyncKnowledgeJobsSummary = typeof DashboardSyncKnowledgeJobsSummary.Type

export const DashboardSyncKnowledgeJobGroupSummary = Schema.Struct({
  jobs_total: Schema.mutableKey(Schema.Number),
  jobs_succeeded: Schema.mutableKey(Schema.Number),
  jobs_failed: Schema.mutableKey(Schema.Number),
  jobs_processing: Schema.mutableKey(Schema.Number)
})
export type DashboardSyncKnowledgeJobGroupSummary = typeof DashboardSyncKnowledgeJobGroupSummary.Type

export const DashboardSyncDiscordSummary = Schema.Struct({
  refresh: Schema.mutableKey(Schema.NullOr(Schema.Struct({ status: Schema.mutableKey(Schema.Literals(["running", "ok", "failed"])), detail: Schema.mutableKey(Schema.NullOr(Schema.String)), at: Schema.mutableKey(Schema.NullOr(Schema.String)), messages_pulled: Schema.mutableKey(Schema.NullOr(Schema.Number)) })))
})
export type DashboardSyncDiscordSummary = typeof DashboardSyncDiscordSummary.Type

export const GameEventActor = Schema.Literals(["operator", "runner", "agent", "guardian", "external_observer"])
export type GameEventActor = typeof GameEventActor.Type

export const GameEventSubjectKind = Schema.Literals(["game", "run", "sync_workflow", "sync_push", "knowledge_job", "game_knowledge"])
export type GameEventSubjectKind = typeof GameEventSubjectKind.Type

export const GameEventJsonPrimitive = Schema.NullOr(Schema.Union([Schema.Boolean, Schema.Number, Schema.String]))
export type GameEventJsonPrimitive = typeof GameEventJsonPrimitive.Type
// TODO(port:S-ALIAS) GameEventJsonValue stays a TypeScript type: it refers to itself, and a recursive Schema needs Schema.suspend.
export type GameEventJsonValue =
  | GameEventJsonPrimitive
  | GameEventJsonObject
  | GameEventJsonValue[];
// TODO(port:S-STRUCT) GameEventJsonObject stays a TypeScript type: it uses GameEventJsonValue, which stays a TypeScript type.
export interface GameEventJsonObject {
  [key: string]: GameEventJsonValue;
}

// TODO(port:S-STRUCT) GameEventDto stays a TypeScript type: it uses GameEventJsonObject, which stays a TypeScript type.
export interface GameEventDto {
  event_id: string;
  sequence: number;
  event_type: string;
  schema_version: number;
  game_id: string;
  subject_kind: GameEventSubjectKind;
  subject_id: string;
  correlation_id: string;
  causation_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  actor: GameEventActor;
  occurred_at: string;
  payload_summary: GameEventJsonObject;
}

// TODO(port:S-STRUCT) GameEventQueryPage stays a TypeScript type: it uses GameEventDto, which stays a TypeScript type.
export interface GameEventQueryPage {
  events: GameEventDto[];
  has_more: boolean;
  next_after_sequence: number | null;
}

export const GameEventCauseEvent = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("event")),
  event_id: Schema.mutableKey(Schema.String),
  sequence: Schema.mutableKey(Schema.Number),
  event_type: Schema.mutableKey(Schema.String),
  correlation_id: Schema.mutableKey(Schema.String),
  subject_kind: Schema.mutableKey(GameEventSubjectKind),
  subject_id: Schema.mutableKey(Schema.String)
})
export type GameEventCauseEvent = typeof GameEventCauseEvent.Type

export const GameEventCauseCommand = Schema.Struct({
  kind: Schema.mutableKey(Schema.Literal("command")),
  command_id: Schema.mutableKey(Schema.String)
})
export type GameEventCauseCommand = typeof GameEventCauseCommand.Type

export const GameEventCause = Schema.Union([GameEventCauseEvent, GameEventCauseCommand])
export type GameEventCause = typeof GameEventCause.Type

// TODO(port:S-STRUCT) ReconstructedGameEvent stays a TypeScript type: it uses GameEventDto, which stays a TypeScript type.
export interface ReconstructedGameEvent extends GameEventDto {
  caused_by: GameEventCause;
}

export const KernelTraceDeepLinkDto = Schema.Struct({
  app_session_id: Schema.mutableKey(Schema.String),
  container_id: Schema.mutableKey(Schema.String),
  kernel_event_id: Schema.mutableKey(Schema.String),
  href: Schema.mutableKey(Schema.String)
})
export type KernelTraceDeepLinkDto = typeof KernelTraceDeepLinkDto.Type

/** A server-projected event-to-kernel-trace join. The trace target comes only from href. */
export const GameEventKernelTraceProjection = Schema.Struct({
  ...KernelTraceDeepLinkDto.fields,
  event_id: Schema.mutableKey(Schema.String)
})
export type GameEventKernelTraceProjection = typeof GameEventKernelTraceProjection.Type

// TODO(port:S-STRUCT) GameEventReconstructionPage stays a TypeScript type: it uses ReconstructedGameEvent, which stays a TypeScript type.
export interface GameEventReconstructionPage {
  game_id: string;
  correlation_id: string;
  events: ReconstructedGameEvent[];
  has_more: boolean;
  next_after_sequence: number | null;
  kernel_traces: GameEventKernelTraceProjection[];
}

export const RunDetails = Schema.Struct({
  game: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(GameSummary))),
  stateDir: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  generatedAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  summary: Schema.mutableKey(Schema.optionalKey(JsonObject)),
  timeline: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  workerStates: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  events: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  sessions: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  targetClaims: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  epochTargets: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  improvements: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  improvedFiles: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(JsonObject)))),
  knowledgeIntake: Schema.mutableKey(Schema.optionalKey(JsonObject))
})
export type RunDetails = typeof RunDetails.Type

// TODO(port:S-STRUCT) WorkerStateTrace stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface WorkerStateTrace extends JsonObject {
  runId: string;
  workerStateId: string;
}

export const PromptPreviewAgentId = Schema.Literals(["worker", "pr-reviewer", "pr-splitter", "librarian", "reconcile", "qa-repair"])
export type PromptPreviewAgentId = typeof PromptPreviewAgentId.Type
export const PromptPreviewSource = Schema.Literals(["latest", "sample"])
export type PromptPreviewSource = typeof PromptPreviewSource.Type

export const PromptPreviewStats = Schema.Struct({
  tokens: Schema.mutableKey(Schema.Number),
  unresolvedPlaceholders: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type PromptPreviewStats = typeof PromptPreviewStats.Type

export const PromptPreview = Schema.Struct({
  agent: Schema.mutableKey(PromptPreviewAgentId),
  requestedSource: Schema.mutableKey(PromptPreviewSource),
  contextSource: Schema.mutableKey(PromptPreviewSource),
  generatedAt: Schema.mutableKey(Schema.String),
  game: Schema.mutableKey(Schema.NullOr(GameSummary)),
  repoRoot: Schema.mutableKey(Schema.String),
  stateDir: Schema.mutableKey(Schema.String),
  graphDbPath: Schema.mutableKey(Schema.String),
  systemPrompt: Schema.mutableKey(Schema.String),
  userPrompt: Schema.mutableKey(Schema.String),
  systemTemplatePath: Schema.mutableKey(Schema.String),
  userTemplatePath: Schema.mutableKey(Schema.String),
  systemStats: Schema.mutableKey(PromptPreviewStats),
  userStats: Schema.mutableKey(PromptPreviewStats),
  context: Schema.mutableKey(JsonObject),
  warnings: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type PromptPreview = typeof PromptPreview.Type

/** A durable decomp standard record loaded from the decomp_standards source. */
export const StandardRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  /** Root the record was read from: the selected game's tree or the composed global tree (`knowledge/global`). */
  scope: Schema.mutableKey(Schema.optionalKey(Schema.Literals(["game", "global"]))),
  title: Schema.mutableKey(Schema.String),
  summary: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  status: Schema.mutableKey(Schema.String),
  family: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  disposition: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  severity: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  qaEnforcement: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  workerFacing: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  retiredInto: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  qaRuleIds: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  examplePolicy: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  preferredRepairs: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  exampleCount: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  canonicalExample: Schema.mutableKey(Schema.optionalKey(Schema.suspend(() => StandardExampleRecord))),
  do: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  doNot: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  evidenceRefs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type StandardRecord = typeof StandardRecord.Type

/** A targeted repair/review example tied to a standard and optional QA rule. */
export const StandardExampleRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  standardId: Schema.mutableKey(Schema.String),
  qaRuleId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  severity: Schema.mutableKey(Schema.String),
  badPattern: Schema.mutableKey(Schema.String),
  preferredShape: Schema.mutableKey(Schema.String),
  description: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  evidenceRef: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type StandardExampleRecord = typeof StandardExampleRecord.Type

/** Source/tool inventory surfaced by the Knowledge Base. */
export const KnowledgeInventory = Schema.Struct({
  globalSources: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  gameSources: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  roots: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ gameKnowledgeRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)), sourcesRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)), resourceGraphRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)), graphDbPath: Schema.mutableKey(Schema.optionalKey(Schema.String)) }))),
  validation: Schema.mutableKey(JsonObject),
  pr: Schema.mutableKey(JsonObject)
})
export type KnowledgeInventory = typeof KnowledgeInventory.Type

/** Payload returned by GET /api/standards for the Knowledge Base surface. */
export const StandardsPayload = Schema.Struct({
  game: Schema.mutableKey(Schema.NullOr(GameSummary)),
  sourcePath: Schema.mutableKey(Schema.String),
  examplesPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /** Global standards root composed after the game's own root, when it differs. */
  globalSourcePath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  records: Schema.mutableKey(Schema.mutable(Schema.Array(StandardRecord))),
  examples: Schema.mutableKey(Schema.mutable(Schema.Array(StandardExampleRecord))),
  /** Rendered <decomp_standards> XML as worker/QA prompts see it. */
  effectiveXml: Schema.mutableKey(Schema.String),
  /** The structured context object the knowledge package exposes. */
  context: Schema.mutableKey(JsonObject),
  inventory: Schema.mutableKey(KnowledgeInventory),
  warnings: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type StandardsPayload = typeof StandardsPayload.Type

/** `approving`: an approval is being published (a stuck one can be decided again after the server's stale window). */
export const EvidenceReviewStatus = Schema.Literals(["open", "approving", "approved", "rejected"])
export type EvidenceReviewStatus = typeof EvidenceReviewStatus.Type
export const EvidenceReviewStatusFilter = Schema.Union([EvidenceReviewStatus, Schema.Literal("all")])
export type EvidenceReviewStatusFilter = typeof EvidenceReviewStatusFilter.Type
export const EvidenceReviewDecision = Schema.Literals(["approved", "rejected"])
export type EvidenceReviewDecision = typeof EvidenceReviewDecision.Type

/** One deduplicated human evidence-review request (snake_case, as the server persists it). */
export const EvidenceReview = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  game: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  /** Mangled target function. */
  symbol: Schema.mutableKey(Schema.String),
  base_rev: Schema.mutableKey(Schema.String),
  /** Set for an unverified-match target: one approval writes a row for each base. */
  claim_base_rev: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  trusted_base_rev: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  site_file: Schema.mutableKey(Schema.String),
  site_lines: Schema.mutableKey(Schema.mutable(Schema.Tuple([Schema.Number, Schema.Number]))),
  group_digest: Schema.mutableKey(Schema.String),
  callee: Schema.mutableKey(Schema.NullOr(Schema.String)),
  callee_symbol: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** Unified-diff-style text of the edit group. */
  patch: Schema.mutableKey(Schema.String),
  /** `{ gate: {...}, worker: {...} | null }` */
  evidence: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
  status: Schema.mutableKey(EvidenceReviewStatus),
  decided_by: Schema.mutableKey(Schema.NullOr(Schema.String)),
  note: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** How many rejected attempts hit this request. */
  occurrences: Schema.mutableKey(Schema.Number),
  /** The request revision; a decision sends the one it was made on and fails if the request changed since. */
  revision: Schema.mutableKey(Schema.Number),
  created_at: Schema.mutableKey(Schema.String),
  updated_at: Schema.mutableKey(Schema.String),
  decided_at: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type EvidenceReview = typeof EvidenceReview.Type

/** Payload returned by GET /api/evidence-reviews. */
export const EvidenceReviewsPayload = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  reviews: Schema.mutableKey(Schema.mutable(Schema.Array(EvidenceReview)))
})
export type EvidenceReviewsPayload = typeof EvidenceReviewsPayload.Type

/** Body of POST /api/evidence-reviews/decision. */
export const EvidenceReviewDecisionBody = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  id: Schema.mutableKey(Schema.String),
  /** The revision the operator saw. */
  revision: Schema.mutableKey(Schema.Number),
  decision: Schema.mutableKey(EvidenceReviewDecision),
  note: Schema.mutableKey(Schema.String),
  decidedBy: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type EvidenceReviewDecisionBody = typeof EvidenceReviewDecisionBody.Type

/** Response of POST /api/evidence-reviews/decision. */
export const EvidenceReviewDecisionResult = Schema.Struct({
  review: Schema.mutableKey(EvidenceReview),
  approval: Schema.mutableKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  /** Every site-bound row the approval wrote (one per base). */
  approvals: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))))),
  requeue: Schema.mutableKey(Schema.Struct({ status: Schema.mutableKey(Schema.Literals(["requeued", "deferred", "none"])), message: Schema.mutableKey(Schema.String) }))
})
export type EvidenceReviewDecisionResult = typeof EvidenceReviewDecisionResult.Type
