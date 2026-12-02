import { globalStandardsContext } from "@server/core/knowledge";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  backfillLibrarianPrompt,
} from "@server/core/agent-catalog/agents/knowledge/backfill-librarian";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { runMeleeKernelPiAgent as runPiAgent } from "@server/infrastructure/agent-runtime/kernel-pi-runner";
import { parseJsonObject } from "@server/infrastructure/agent-runtime/runtime";
import { createMeleeKernelSpawnContext } from "@server/infrastructure/kernel/bridge/spawn-context";
import {
  applyLibrarianPass,
  createSharedGate,
  type ApplyItemResult,
  type ApplyReport,
  type SharedGate,
} from "../apply/index.js";
import type { KnowledgeIndexDb } from "../index/db.js";
import { resolveKnowledgeCheckout } from "../checkout.js";
import {
  prioritizeTargets,
  type PrioritizedTargetRow,
} from "../migration/prioritize.js";
import {
  stampSubjectIndexed,
  type KnowledgeStoreHandle,
} from "../records/index.js";
import { type BackfillContextError, buildPassContextEffect, type BackfillPassContext } from "./context.js";
import { fromPromise, fromSync, reason, type Rejected, runPromise } from "@server/core/shared/run";
import { awaitWithDeadline } from "../summarizer-job/deadline.js";
import { Console, Data, Effect, Exit, Option, Schema } from "effect"

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 900_000;


/**
 * The librarian sees standards only to recognize standard-mandated code shapes (so it never curates
 * them as patterns). Project the worker/QA-facing standards context down to what recognition needs.
 */
export function librarianStandardsView(context: Record<string, unknown>): unknown {
  const standards = Array.isArray(context.standards) ? context.standards : [];
  return {
    note: "Recognition only: id, title, and summary per accepted standard.",
    standards: standards
      .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
      .filter((entry) => entry.status === undefined || entry.status === "accepted")
      .map((entry) => ({ id: entry.id, title: entry.title, summary: entry.summary })),
  };
}

export const LibrarianPassEnvelope = Schema.Struct({
  facts: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Unknown))),
  links: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Unknown))),
  entities: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Unknown))),
  merges: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Unknown)))
})
export type LibrarianPassEnvelope = typeof LibrarianPassEnvelope.Type

export const BackfillPassTimings = Schema.Struct({
  startedAt: Schema.mutableKey(Schema.String),
  endedAt: Schema.mutableKey(Schema.String),
  contextMs: Schema.mutableKey(Schema.Number),
  modelMs: Schema.mutableKey(Schema.Number),
  applyMs: Schema.mutableKey(Schema.Number),
  wallMs: Schema.mutableKey(Schema.Number)
})
export type BackfillPassTimings = typeof BackfillPassTimings.Type

// BackfillPassArtifact stays a TypeScript type: it uses `BackfillPassContext["target"]`, which has no exact Schema.
export interface BackfillPassArtifact {
  run_id: string;
  target: BackfillPassContext["target"];
  context: BackfillPassContext;
  proposal: LibrarianPassEnvelope;
  apply_report: ApplyReport;
  timings: BackfillPassTimings;
  model: string;
  dry_run: boolean;
}

// BackfillPassResult stays a TypeScript type: it uses the imported type PrioritizedTargetRow.
export interface BackfillPassResult {
  target: PrioritizedTargetRow;
  context: BackfillPassContext;
  proposal: LibrarianPassEnvelope;
  applyReport: ApplyReport;
  timings: BackfillPassTimings;
  artifactPath: string;
}

export interface BackfillRunLog {
  append(entry: Record<string, unknown>): Promise<void>;
}

export interface BackfillPassDeps {
  runId: string;
  globals: GlobalArgs;
  sharedWriteGate: SharedGate;
  dryRun?: boolean | undefined;
  checkoutRoot?: string | undefined;
  headRevision?: string | undefined;
  prsRoot?: string | undefined;
  timeoutMs?: number | undefined;
  runPiAgent?: typeof runPiAgent | undefined;
  runLog?: BackfillRunLog;
  now?: (() => string) | undefined;
  clockMs?: (() => number) | undefined;
}

export interface BackfillRunOptions {
  runId: string;
  globals: GlobalArgs;
  indexDb?: Pick<KnowledgeIndexDb, "db"> | undefined;
  limit?: number | undefined;
  shard?: { index: number; count: number } | undefined;
  concurrency?: number;
  maxConsecutiveFailures?: number;
  minDirectScore?: number | undefined;
  dryRun?: boolean | undefined;
  stopFile?: string | undefined;
  checkoutRoot?: string | undefined;
  headRevision?: string | undefined;
  prsRoot?: string | undefined;
  timeoutMs?: number | undefined;
  runPiAgent?: typeof runPiAgent | undefined;
  now?: (() => string) | undefined;
  clockMs?: (() => number) | undefined;
}

export const BackfillDurationSummary = Schema.Struct({
  min: Schema.mutableKey(Schema.Number),
  max: Schema.mutableKey(Schema.Number),
  mean: Schema.mutableKey(Schema.Number),
  p50: Schema.mutableKey(Schema.Number)
})
export type BackfillDurationSummary = typeof BackfillDurationSummary.Type

export const BackfillSummary = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  dryRun: Schema.mutableKey(Schema.Boolean),
  shard: Schema.mutableKey(Schema.NullOr(Schema.Struct({ index: Schema.mutableKey(Schema.Number), count: Schema.mutableKey(Schema.Number) }))),
  passesRun: Schema.mutableKey(Schema.Number),
  passesApplied: Schema.mutableKey(Schema.Number),
  itemsApplied: Schema.mutableKey(Schema.Number),
  itemsRejected: Schema.mutableKey(Schema.Number),
  itemsSkipped: Schema.mutableKey(Schema.Number),
  passesFailed: Schema.mutableKey(Schema.Number),
  targetsSkipped: Schema.mutableKey(Schema.Number),
  aborted: Schema.mutableKey(Schema.Boolean),
  stopped: Schema.mutableKey(Schema.Boolean),
  wallMs: Schema.mutableKey(Schema.Number),
  perPassMs: Schema.mutableKey(BackfillDurationSummary)
})
export type BackfillSummary = typeof BackfillSummary.Type

/** A backfill pass produced no usable proposal: a model failure or timeout, invalid JSON, or a malformed envelope. */
export class BackfillPassError extends Data.TaggedError("BackfillPassError")<{ readonly message: string }> {}

/** The backfill run options are invalid. */
export class BackfillOptionsError extends Data.TaggedError("BackfillOptionsError")<{ readonly message: string }> {}

const passError = (message: string) => new BackfillPassError({ message });
const optionsError = (message: string) => new BackfillOptionsError({ message });

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function targetSlug(stableKey: string): string {
  const slug = stableKey.replace(/[^A-Za-z0-9]+/g, "-");
  if (slug.length <= 180) return slug;
  const suffix = createHash("sha256").update(stableKey).digest("hex").slice(0, 16);
  return `${slug.slice(0, 180)}-${suffix}`;
}

function runDirectory(stateDir: string, runId: string): string {
  return resolve(stateDir, "knowledge_v2", "backfill", runId);
}

const appendLogLine = (path: string, line: string): Effect.Effect<void, Rejected> =>
  Effect.gen(function* () {
    yield* fromPromise(() => mkdir(resolve(path, ".."), { recursive: true }));
    yield* fromPromise(() => appendFile(path, line, "utf8"));
  });

/** Appends run-log entries one after another: each append starts once the one before it settled. */
export function createBackfillRunLog(path: string): BackfillRunLog {
  let tail: Promise<void> = Promise.resolve();
  return {
    append(entry): Promise<void> {
      const line = `${JSON.stringify(entry)}\n`;
      const result = tail.then(() => runPromise(appendLogLine(path, line)));
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function truncateArtifactStrings<T>(value: T): T {
  if (typeof value === "string") {
    if (value.length <= 20_000) return value;
    return `${value.slice(0, 20_000)}[truncated, original ${value.length} chars]` as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateArtifactStrings(item)) as T;
  }
  if (plainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, truncateArtifactStrings(item)]),
    ) as T;
  }
  return value;
}

const validateEnvelope = (value: Record<string, unknown>): Effect.Effect<LibrarianPassEnvelope, BackfillPassError> => {
  if (!Array.isArray(value.facts)
    || !Array.isArray(value.links)
    || !Array.isArray(value.entities)
    || !Array.isArray(value.merges)) {
    return Effect.fail(passError("backfill librarian returned a malformed librarian_pass_v1 envelope"));
  }
  return Effect.succeed(value as unknown as LibrarianPassEnvelope);
};

const modelProposal = (
  target: PrioritizedTargetRow,
  context: BackfillPassContext,
  deps: BackfillPassDeps,
  outputDir: string,
  correction?: { previous_output: string; parse_error: string },
): Effect.Effect<LibrarianPassEnvelope, BackfillPassError | Rejected> => Effect.gen(function* () {
  const startedAt = Date.now();
  const timeoutMs = deps.timeoutMs
    ?? (deps.globals.agentTimeoutSeconds || DEFAULT_TIMEOUT_MS / 1_000) * 1_000;
  yield* fromPromise(() => mkdir(outputDir, { recursive: true }));
  const game = deps.globals.game;
  const gameId = deps.globals.game?.gameId ?? deps.globals.gameId;
  const headRevision = deps.headRevision;
  const checkoutRoot = deps.checkoutRoot;
  const standardsGameId = deps.globals.gameId;
  const raced = yield* awaitWithDeadline(() => (deps.runPiAgent ?? runPiAgent)({
    role: "librarian",
    catalogAgentId: "backfill-librarian",
    // The backfill pass reads and proposes; it never edits code and must cite only V2 locators.
    // The librarian profile is the allow-list for V2 research tools and the code graph.
    cwd: deps.globals.repoRoot,
    prompt: backfillLibrarianPrompt({
      task: {
        run_id: deps.runId,
        game_id: deps.globals.gameId ?? "melee",
        ...(headRevision === undefined ? {} : { head_revision: headRevision }),
        target_stable_key: target.stable_key,
        ...(correction ? { output_correction: correction } : {}),
        instruction: correction
          ? "Correct the JSON syntax in output_correction.previous_output using output_correction.parse_error. Preserve the research and return the complete corrected object."
          : "Work the fill-out subjects in order — linked entities first, the target last — researching each across every resource before devising its facts.",
      },
      fillOutSubjects: context.fillOut,
      supportingSubjects: context.supporting,
      decompStandards: librarianStandardsView(globalStandardsContext(standardsGameId === undefined ? {} : { gameId: standardsGameId })),
      ...(checkoutRoot === undefined ? {} : { checkoutRoot }),
      repoRoot: deps.globals.repoRoot,
      stateDir: deps.globals.stateDir,
      ...(game === undefined ? {} : { game }),
    }),
    outputDir,
    dryRun: deps.globals.dryRunAgents,
    provider: deps.globals.provider,
    model: deps.globals.model,
    thinkingLevel: deps.globals.thinkingLevel,
    timeoutMs,
    toolContext: {
      ...(checkoutRoot === undefined ? {} : { knowledgeCheckoutRoot: checkoutRoot }),
      repoRoot: deps.globals.repoRoot,
      stateDir: deps.globals.stateDir,
      ...(game === undefined ? {} : { game }),
    },
    kernelContext: createMeleeKernelSpawnContext({
      kind: "knowledge-curation",
      ...(gameId === undefined ? {} : { gameId }),
      sessionId: deps.runId,
      runId: deps.runId,
      jobId: `kg2-backfill:${deps.runId}:${target.target_id}`,
      jobKind: "Backfill",
      itemId: target.target_id,
      targetId: target.target_id,
      phase: "knowledge-curation",
      workingDir: deps.globals.repoRoot,
      metadata: { targetStableKey: target.stable_key },
    }),
  }), timeoutMs);
  if (Option.isNone(raced)) return yield* passError(`backfill librarian timed out after ${timeoutMs}ms`);
  const result = raced.value;
  if (result.failed || result.providerError || result.dryRun) {
    return yield* passError(result.error ?? result.providerError ?? "backfill librarian did not produce proposal output");
  }
  const parsed = yield* fromSync(() => parseJsonObject(result.rawText));
  if (parsed.object === null) {
    let parseError = parsed.error ?? "backfill librarian output was not JSON";
    const strict = yield* Effect.exit(fromSync((): unknown => JSON.parse(result.rawText)));
    if (Exit.isFailure(strict)) {
      const error = reason(strict.cause);
      parseError += `: ${error instanceof Error ? error.message : String(error)}`;
    }
    // One correction call shares the original deadline and slot. Invalid output
    // never reaches applyLibrarianPass; the corrected proposal uses all its gates.
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (!correction && remainingMs > 0) {
      return yield* modelProposal(target, context, { ...deps, timeoutMs: remainingMs },
        resolve(outputDir, "json-correction"), {
          previous_output: result.rawText,
          parse_error: parseError,
        });
    }
    return yield* passError(parseError);
  }
  return yield* validateEnvelope(parsed.object);
});

function entityLocatorsFromAppliedItems(items: ApplyItemResult[]): Set<string> {
  const locators = new Set<string>();
  const addSubject = (value: unknown): void => {
    if (record(value) && typeof value.entity_locator === "string") locators.add(value.entity_locator);
  };
  for (const result of items) {
    if (result.action !== "applied" || !record(result.item)) continue;
    if (result.itemKind === "fact") addSubject(result.item.subject);
    else if (result.itemKind === "link") {
      addSubject(result.item.from);
      addSubject(result.item.to);
    }
  }
  return locators;
}

function stampAppliedSubjects(
  store: KnowledgeStoreHandle,
  context: BackfillPassContext,
  report: ApplyReport,
  indexedAt: string,
): void {
  stampSubjectIndexed(store, { targetId: context.target.id }, indexedAt);
  const appliedLocators = entityLocatorsFromAppliedItems(report.items);
  for (const entity of context.linkedEntities) {
    if (appliedLocators.has(entity.locator)) {
      stampSubjectIndexed(store, { entityId: entity.id }, indexedAt);
    }
  }
}

export function runPass(
  store: KnowledgeStoreHandle,
  target: PrioritizedTargetRow,
  deps: BackfillPassDeps,
): Promise<BackfillPassResult> {
  return runPromise(runPassEffect(store, target, deps));
}

export const runPassEffect = (
  store: KnowledgeStoreHandle,
  target: PrioritizedTargetRow,
  deps: BackfillPassDeps,
): Effect.Effect<BackfillPassResult, BackfillPassError | BackfillContextError | Rejected> => Effect.gen(function* () {
  const clockMs = deps.clockMs ?? Date.now;
  const now = deps.now ?? (() => new Date().toISOString());
  const startedMs = clockMs();
  const startedAt = now();
  const directory = runDirectory(deps.globals.stateDir, deps.runId);
  const slug = targetSlug(target.stable_key);
  const artifactPath = resolve(directory, `${slug}.json`);
  const runLog = deps.runLog ?? createBackfillRunLog(resolve(directory, "run-log.jsonl"));
  let contextMs = 0;
  let modelMs = 0;
  let applyMs = 0;
  return yield* Effect.gen(function* () {
    const explicitCheckoutRoot = deps.checkoutRoot;
    const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
      gameId: deps.globals.gameId ?? "melee",
      stateDir: deps.globals.stateDir,
      ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
    }));
    const checkoutRoot = checkout.checkoutRoot;
    const headRevision = deps.headRevision ?? checkout.headRevision;
    const contextStarted = clockMs();
    const context = yield* buildPassContextEffect(store, target, {
      checkoutRoot,
      checkoutRev: headRevision,
      graphDbPath: deps.globals.graphDbPath,
    });
    contextMs = clockMs() - contextStarted;

    const modelStarted = clockMs();
    const proposal = yield* modelProposal(
      target,
      context,
      { ...deps, checkoutRoot, headRevision },
      resolve(directory, "agent-output", slug),
    );
    modelMs = clockMs() - modelStarted;

    const applyStarted = clockMs();
    const indexedAt = now();
    const prsRoot = deps.prsRoot;
    const dryRun = deps.dryRun;
    const applyReport = yield* fromPromise(() => applyLibrarianPass(store, proposal, {
      scope: context.scope,
      sharedWriteGate: deps.sharedWriteGate,
      checkoutRoot,
      headRevision,
      ...(prsRoot === undefined ? {} : { prsRoot }),
      ...(dryRun === undefined ? {} : { dryRun }),
      now: () => indexedAt,
    }));
    if (deps.dryRun !== true) yield* fromSync(() => stampAppliedSubjects(store, context, applyReport, indexedAt));
    applyMs = clockMs() - applyStarted;

    const endedAt = now();
    const timings: BackfillPassTimings = {
      startedAt,
      endedAt,
      contextMs,
      modelMs,
      applyMs,
      wallMs: clockMs() - startedMs,
    };
    const artifact: BackfillPassArtifact = {
      run_id: deps.runId,
      target: context.target,
      context: truncateArtifactStrings(context),
      proposal,
      apply_report: applyReport,
      timings,
      model: deps.globals.model,
      dry_run: deps.dryRun === true,
    };
    yield* fromPromise(() => mkdir(directory, { recursive: true }));
    yield* fromPromise(() => writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8"));
    yield* fromPromise(() => runLog.append({
      run_id: deps.runId,
      target_id: target.target_id,
      target_stable_key: target.stable_key,
      status: "completed",
      dry_run: deps.dryRun === true,
      apply_report: applyReport,
      timings,
      artifact_path: artifactPath,
    }));
    return { target, context, proposal, applyReport, timings, artifactPath };
  }).pipe(
    // A failed pass is logged, then fails with its own error (a failed log write replaces it, as a rejected append did).
    Effect.catchCause((cause) => fromPromise(() => runLog.append({
      run_id: deps.runId,
      target_id: target.target_id,
      target_stable_key: target.stable_key,
      status: "failed",
      dry_run: deps.dryRun === true,
      error: errorMessage(reason(cause)),
      timings: {
        startedAt,
        endedAt: now(),
        contextMs,
        modelMs,
        applyMs,
        wallMs: clockMs() - startedMs,
      },
    })).pipe(Effect.andThen(Effect.failCause(cause)))),
  );
});

const validateRunOptions = (options: BackfillRunOptions): Effect.Effect<void, BackfillOptionsError> => Effect.gen(function* () {
  if (options.runId.trim().length === 0) return yield* optionsError("runId is required");
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    return yield* optionsError("concurrency must be a positive integer");
  }
  if (options.maxConsecutiveFailures !== undefined
    && (!Number.isSafeInteger(options.maxConsecutiveFailures) || options.maxConsecutiveFailures < 1)) {
    return yield* optionsError("maxConsecutiveFailures must be a positive integer");
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
    return yield* optionsError("limit must be a non-negative integer");
  }
  if (options.minDirectScore !== undefined
    && (!Number.isFinite(options.minDirectScore) || options.minDirectScore < 0)) {
    return yield* optionsError("minDirectScore must be a non-negative number");
  }
  if (options.shard !== undefined) {
    if (!Number.isSafeInteger(options.shard.index) || options.shard.index < 0) {
      return yield* optionsError("shard index must be a non-negative integer");
    }
    if (!Number.isSafeInteger(options.shard.count) || options.shard.count < 1) {
      return yield* optionsError("shard count must be a positive integer");
    }
    if (options.shard.index >= options.shard.count) {
      return yield* optionsError("shard index must be less than shard count");
    }
  }
});

function durationSummary(values: number[]): BackfillDurationSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    mean: sorted.length === 0 ? 0 : total / sorted.length,
    p50: sorted[Math.floor((sorted.length - 1) / 2)] ?? 0,
  };
}

export function runBackfill(
  store: KnowledgeStoreHandle,
  options: BackfillRunOptions,
): Promise<BackfillSummary> {
  return runPromise(runBackfillEffect(store, options));
}

export const runBackfillEffect = (
  store: KnowledgeStoreHandle,
  options: BackfillRunOptions,
): Effect.Effect<BackfillSummary, BackfillOptionsError | Rejected> => Effect.gen(function* () {
  yield* validateRunOptions(options);
  const clockMs = options.clockMs ?? Date.now;
  const startedMs = clockMs();
  const explicitCheckoutRoot = options.checkoutRoot;
  const checkout = yield* fromSync(() => resolveKnowledgeCheckout({
    gameId: options.globals.gameId ?? "melee",
    stateDir: options.globals.stateDir,
    ...(explicitCheckoutRoot === undefined ? {} : { explicitCheckoutRoot }),
  }));
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 5;
  const stopFile = options.stopFile
    ?? resolve(options.globals.stateDir, "knowledge_v2", "backfill", `${options.runId}.stop`);
  const allTargets = (yield* fromSync(() => prioritizeTargets(store, options.indexDb, {
    includeZeroMaterial: true,
  }))).rows;
  const eligibleTargets = allTargets.filter((target) => target.indexed_at === null
    && (options.minDirectScore === undefined || target.direct_score >= options.minDirectScore));
  const limitedTargets = options.limit === undefined
    ? eligibleTargets
    : eligibleTargets.slice(0, options.limit);
  const shard = options.shard;
  const targets = shard === undefined
    ? limitedTargets
    : limitedTargets.filter((_, position) => position % shard.count === shard.index);
  const sharedWriteGate = createSharedGate();
  const runLog = createBackfillRunLog(resolve(runDirectory(options.globals.stateDir, options.runId), "run-log.jsonl"));

  let nextIndex = 0;
  let claimed = 0;
  let consecutiveFailures = 0;
  let aborted = false;
  let stopped = false;
  let passesRun = 0;
  let passesApplied = 0;
  let itemsApplied = 0;
  let itemsRejected = 0;
  let itemsSkipped = 0;
  let passesFailed = 0;
  const passDurations: number[] = [];

  const claim = (): PrioritizedTargetRow | undefined => {
    if (aborted || stopped || nextIndex >= targets.length) return undefined;
    if (existsSync(stopFile)) {
      stopped = true;
      return undefined;
    }
    const target = targets[nextIndex];
    nextIndex += 1;
    claimed += 1;
    return target;
  };

  const lane: Effect.Effect<void> = Effect.gen(function* () {
    for (;;) {
      const target = claim();
      if (target === undefined) return;
      const passStarted = clockMs();
      passesRun += 1;
      const pass = yield* Effect.exit(runPassEffect(store, target, {
        runId: options.runId,
        globals: options.globals,
        sharedWriteGate,
        dryRun: options.dryRun,
        checkoutRoot: checkout.checkoutRoot,
        headRevision: options.headRevision ?? checkout.headRevision,
        prsRoot: options.prsRoot,
        timeoutMs: options.timeoutMs,
        runPiAgent: options.runPiAgent,
        runLog,
        now: options.now,
        clockMs: options.clockMs,
      }));
      if (Exit.isSuccess(pass)) {
        consecutiveFailures = 0;
        const counts = pass.value.applyReport.counts;
        passesApplied += 1;
        itemsApplied += counts.applied;
        itemsRejected += counts.rejected;
        itemsSkipped += counts.skipped;
      } else {
        passesFailed += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures > maxConsecutiveFailures) aborted = true;
      }
      passDurations.push(clockMs() - passStarted);
    }
  });

  yield* Effect.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => lane), { concurrency: "unbounded", discard: true });
  const summary: BackfillSummary = {
    runId: options.runId,
    dryRun: options.dryRun === true,
    shard: shard ?? null,
    passesRun,
    passesApplied,
    itemsApplied,
    itemsRejected,
    itemsSkipped,
    passesFailed,
    targetsSkipped: allTargets.length - claimed,
    aborted,
    stopped,
    wallMs: clockMs() - startedMs,
    perPassMs: durationSummary(passDurations),
  };
  yield* Console.log(JSON.stringify(summary));
  return summary;
});
