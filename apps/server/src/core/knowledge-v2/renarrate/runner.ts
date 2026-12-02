import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { workerSummarizerPrompt } from "@server/core/agent-catalog/agents/knowledge/worker-summarizer";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import {
  loadWorkerCondenseInput,
  type AttemptRecordWorkerCondenseInput,
} from "@server/core/knowledge/jobs/attempt-record.js";
import { knowledgeHarnessSessionId } from "@server/core/knowledge/jobs/harness-session.js";
import type { StateStore } from "@server/core/orchestrator-state";
import { runMeleeKernelPiAgent as realRunPiAgent } from "@server/infrastructure/agent-runtime/kernel-pi-runner";
import { parseJsonObject } from "@server/infrastructure/agent-runtime/runtime";
import { createMeleeKernelSpawnContext } from "@server/infrastructure/kernel/bridge/spawn-context";
import { insertRunNarrative, type KnowledgeStoreHandle } from "../records/index.js";
import {
  narrativeRowFor,
  narrativeSubmissionsByIdEffect,
  validateNarrativeEffect,
  type WorkerSummaryNarrative,
} from "../summarizer-job/index.js";
import { buildTranscriptPacketEffect } from "../summarizer-job/transcript.js";
import { awaitWithDeadline } from "../summarizer-job/deadline.js";
import { immediateTransaction } from "../storage/transaction.js";
import { fromPromise, fromSync, type Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Console, Data, Effect, Option, Schema } from "effect"

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 600;

export const RenarrateOutcome = Schema.Literals(["match", "improvement", "no_change", "error"])
export type RenarrateOutcome = typeof RenarrateOutcome.Type
export const RenarrateSkipReason = Schema.Literals(["already_narrated", "no_worker_state", "no_transcript", "model_failure"])
export type RenarrateSkipReason = typeof RenarrateSkipReason.Type

export const RenarratePopulationRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  target_id: Schema.mutableKey(Schema.String),
  worker_state_id: Schema.mutableKey(Schema.String),
  run_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  goal: Schema.mutableKey(Schema.String),
  baseline: Schema.mutableKey(Schema.String),
  final_outcome: Schema.mutableKey(RenarrateOutcome),
  error_type: Schema.mutableKey(Schema.NullOr(Schema.String)),
  integration: Schema.mutableKey(Schema.NullOr(Schema.String)),
  started_at: Schema.mutableKey(Schema.String),
  ended_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  closed_at: Schema.mutableKey(Schema.String),
  target_stable_key: Schema.mutableKey(Schema.String)
})
export type RenarratePopulationRow = typeof RenarratePopulationRow.Type

export const StoredSubmissionRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  seq: Schema.mutableKey(Schema.Number),
  description: Schema.mutableKey(Schema.String),
  hypothesis: Schema.mutableKey(Schema.NullOr(Schema.String)),
  score: Schema.mutableKey(Schema.Number),
  submitted_at: Schema.mutableKey(Schema.String),
  runtime_ref: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type StoredSubmissionRow = typeof StoredSubmissionRow.Type

export const RenarrateWouldUpdate = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  seq: Schema.mutableKey(Schema.Number),
  description: Schema.mutableKey(Schema.String)
})
export type RenarrateWouldUpdate = typeof RenarrateWouldUpdate.Type

export const RenarratePassTimings = Schema.Struct({
  startedAt: Schema.mutableKey(Schema.String),
  endedAt: Schema.mutableKey(Schema.String),
  contextMs: Schema.mutableKey(Schema.Number),
  modelMs: Schema.mutableKey(Schema.Number),
  writeMs: Schema.mutableKey(Schema.Number),
  wallMs: Schema.mutableKey(Schema.Number)
})
export type RenarratePassTimings = typeof RenarratePassTimings.Type

// RenarratePassArtifact stays a TypeScript type: it uses the imported type WorkerSummaryNarrative.
export interface RenarratePassArtifact {
  worker_run_id: string;
  worker_state_id: string;
  status: "completed" | "skipped";
  skip_reason?: RenarrateSkipReason;
  error?: string;
  attempts?: 1 | 2;
  target: { id: string; stable_key: string };
  digest?: { run: RenarratePopulationRow; submissions: StoredSubmissionRow[]; checkpoints: unknown[] };
  narrative?: WorkerSummaryNarrative;
  would_update: RenarrateWouldUpdate[];
  timings: RenarratePassTimings;
  model: string;
  dry_run: boolean;
}

// RenarratePassResult stays a TypeScript type: it uses RenarratePassArtifact, which stays a TypeScript type.
export interface RenarratePassResult {
  artifact: RenarratePassArtifact;
  artifactPath: string;
}

export interface RenarrateRunOptions {
  runId: string;
  globals: GlobalArgs;
  orchestratorStore: StateStore;
  limit?: number | undefined;
  concurrency?: number;
  dryRun?: boolean;
  stopFile?: string | undefined;
  outcome?: RenarrateOutcome | undefined;
  workerStateId?: string | undefined;
  timeoutMs?: number;
  runPiAgent?: typeof realRunPiAgent;
  loadCondenseInput?: (workerStateId: string) => AttemptRecordWorkerCondenseInput;
  now?: () => string;
  clockMs?: () => number;
}

export const RenarrateDurationSummary = Schema.Struct({
  min: Schema.mutableKey(Schema.Number),
  max: Schema.mutableKey(Schema.Number),
  mean: Schema.mutableKey(Schema.Number),
  p50: Schema.mutableKey(Schema.Number)
})
export type RenarrateDurationSummary = typeof RenarrateDurationSummary.Type

// RenarrateSummary stays a TypeScript type: it uses a record key `RenarrateSkipReason`.
export interface RenarrateSummary {
  runId: string;
  dryRun: boolean;
  population: number;
  passesRun: number;
  completed: number;
  skipped: number;
  skipReasons: Record<RenarrateSkipReason, number>;
  stopped: boolean;
  wallMs: number;
  perPassMs: RenarrateDurationSummary;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The model output was not a valid narrative for the run's submissions: the pass retries once. */
class NarrativeValidationError extends Data.TaggedError("NarrativeValidationError")<{ readonly message: string }> {}

/** The model call timed out, failed or produced no output: the pass is skipped. */
export class RenarrateModelError extends Data.TaggedError("RenarrateModelError")<{ readonly message: string }> {}

/** The run options are invalid. */
export class RenarrateOptionsError extends Data.TaggedError("RenarrateOptionsError")<{ readonly message: string }> {}

const validationError = (error: unknown) => new NarrativeValidationError({ message: errorMessage(error) });

function runDirectory(stateDir: string, runId: string): string {
  return resolve(stateDir, "knowledge_v2", "renarrate", runId);
}

function outputDirectory(stateDir: string, runId: string, workerRunId: string): string {
  return resolve(stateDir, "knowledge_v2", "renarrate-output", runId, slug(workerRunId));
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-");
}

export function selectRenarratePopulation(
  store: KnowledgeStoreHandle,
  filters: Pick<RenarrateRunOptions, "limit" | "outcome" | "workerStateId"> = {},
): RenarratePopulationRow[] {
  const rows = store.db.query<RenarratePopulationRow, [string | null, string | null, string | null, string | null]>(`
    SELECT wr.id, wr.target_id, wr.worker_state_id, wr.run_id, wr.goal, wr.baseline,
      wr.final_outcome, wr.error_type, wr.integration, wr.started_at, wr.ended_at,
      wr.closed_at, t.stable_key AS target_stable_key
    FROM worker_run wr
    JOIN target t ON t.id = wr.target_id
    LEFT JOIN run_narrative rn ON rn.worker_run_id = wr.id
    WHERE wr.worker_state_id IS NOT NULL
      AND rn.worker_run_id IS NULL
      AND (? IS NULL OR wr.final_outcome = ?)
      AND (? IS NULL OR wr.worker_state_id = ?)
    ORDER BY CASE wr.final_outcome
      WHEN 'match' THEN 0 WHEN 'improvement' THEN 1 WHEN 'no_change' THEN 2 ELSE 3 END,
      wr.closed_at ASC, wr.id ASC
  `).all(filters.outcome ?? null, filters.outcome ?? null, filters.workerStateId ?? null, filters.workerStateId ?? null);
  return filters.limit === undefined ? rows : rows.slice(0, filters.limit);
}

function storedSubmissions(store: KnowledgeStoreHandle, workerRunId: string): StoredSubmissionRow[] {
  return store.db.query<StoredSubmissionRow, [string]>(`SELECT id, seq, description, hypothesis, score,
    submitted_at, runtime_ref FROM submission WHERE worker_run_id = ? ORDER BY seq ASC`).all(workerRunId);
}

const updateRows = (submissions: StoredSubmissionRow[], narrative: WorkerSummaryNarrative) =>
  narrativeSubmissionsByIdEffect(submissions.map((submission) => submission.id), narrative).pipe(
    Effect.map((narrativeById) => submissions.flatMap((submission) => {
      const modelRow = narrativeRowFor(narrativeById, submission.id);
      return [{
        id: submission.id,
        seq: submission.seq,
        description: `${modelRow.approach.trim()} ${modelRow.outcome_reasoning.trim()}`.trim(),
      }];
    })),
  );

const modelNarrative = (
  row: RenarratePopulationRow,
  submissions: StoredSubmissionRow[],
  input: AttemptRecordWorkerCondenseInput,
  options: RenarrateRunOptions,
): Effect.Effect<WorkerSummaryNarrative, NarrativeValidationError | RenarrateModelError | Rejected> =>
  Effect.gen(function* () {
    const timeoutMs = options.timeoutMs
      ?? (options.globals.agentTimeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1_000;
    const outputDir = outputDirectory(options.globals.stateDir, options.runId, row.id);
    yield* fromPromise(() => mkdir(outputDir, { recursive: true }));
    const transcript = yield* buildTranscriptPacketEffect(input.transcripts);
    const game = options.globals.game;
    const gameId = options.globals.game?.gameId ?? options.globals.gameId;
    const raced = yield* awaitWithDeadline(() => (options.runPiAgent ?? realRunPiAgent)({
      role: "pr-reviewer",
      catalogAgentId: "worker-summarizer",
      cwd: options.globals.repoRoot,
      prompt: workerSummarizerPrompt({
        transcript,
        checkpointSubmissionDigest: {
          checkpoints: input.checkpoints,
          submissions,
          run: row,
        },
        targetCardReference: { id: row.target_id, stable_key: row.target_stable_key },
        repoRoot: options.globals.repoRoot,
        stateDir: options.globals.stateDir,
        ...(game === undefined ? {} : { game }),
      }),
      outputDir,
      dryRun: options.globals.dryRunAgents,
      provider: options.globals.provider,
      model: options.globals.model,
      thinkingLevel: options.globals.thinkingLevel,
      timeoutMs,
      toolContext: {
        repoRoot: options.globals.repoRoot,
        stateDir: options.globals.stateDir,
        ...(game === undefined ? {} : { game }),
      },
      kernelContext: createMeleeKernelSpawnContext({
        kind: "knowledge-curation",
        ...(gameId === undefined ? {} : { gameId }),
        sessionId: knowledgeHarnessSessionId({
          globals: options.globals,
          db: options.orchestratorStore.db,
          fallback: row.run_id ?? row.worker_state_id,
        }),
        runId: row.run_id ?? row.worker_state_id,
        jobId: `kg2-renarrate:${options.runId}:${row.id}`,
        jobKind: "WorkerSummary",
        itemId: row.id,
        targetId: row.target_id,
        phase: "knowledge-curation",
        workingDir: options.globals.repoRoot,
        metadata: {
          workerStateId: row.worker_state_id,
          checkpointCount: input.checkpoints.length,
          transcriptCount: input.transcripts.length,
        },
      }),
    }), timeoutMs);
    if (Option.isNone(raced)) return yield* new RenarrateModelError({ message: `worker summarizer timed out after ${timeoutMs}ms` });
    const result = raced.value;
    if (result.failed || result.providerError || result.dryRun) {
      return yield* new RenarrateModelError({ message: result.error ?? result.providerError ?? "worker summarizer did not produce narrative output" });
    }
    const parsed = yield* fromSync(() => parseJsonObject(result.rawText)).pipe(Effect.mapError((error) => validationError(error.cause)));
    if (parsed.object === null) {
      return yield* new NarrativeValidationError({ message: parsed.error ?? "worker summarizer output was not JSON" });
    }
    return yield* validateNarrativeEffect(parsed.object).pipe(Effect.mapError(validationError));
  });

function timings(
  startedAt: string,
  startedMs: number,
  contextMs: number,
  modelMs: number,
  writeMs: number,
  now: () => string,
  clockMs: () => number,
): RenarratePassTimings {
  return { startedAt, endedAt: now(), contextMs, modelMs, writeMs, wallMs: clockMs() - startedMs };
}

export function runRenarratePass(
  store: KnowledgeStoreHandle,
  row: RenarratePopulationRow,
  options: RenarrateRunOptions,
): Promise<RenarratePassResult> {
  return runPromise(runRenarratePassEffect(store, row, options));
}

export const runRenarratePassEffect = (
  store: KnowledgeStoreHandle,
  row: RenarratePopulationRow,
  options: RenarrateRunOptions,
): Effect.Effect<RenarratePassResult, Rejected> =>
  Effect.gen(function* () {
    const now = options.now ?? (() => new Date().toISOString());
    const clockMs = options.clockMs ?? Date.now;
    const startedAt = now();
    const startedMs = clockMs();
    const directory = runDirectory(options.globals.stateDir, options.runId);
    const artifactPath = resolve(directory, `${slug(row.id)}.json`);
    let contextMs = 0;
    let modelMs = 0;
    let writeMs = 0;
    let submissions: StoredSubmissionRow[] = [];
    const target = { id: row.target_id, stable_key: row.target_stable_key };
    const finish = (artifact: RenarratePassArtifact): Effect.Effect<RenarratePassResult, Rejected> =>
      Effect.gen(function* () {
        yield* fromPromise(() => mkdir(directory, { recursive: true }));
        yield* fromPromise(() => writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8"));
        return { artifact, artifactPath };
      });

    const existing = yield* fromSync(() => store.db.query<{ worker_run_id: string }, [string]>(
      "SELECT worker_run_id FROM run_narrative WHERE worker_run_id = ?",
    ).get(row.id));
    if (existing) {
      return yield* finish({
        worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "skipped",
        skip_reason: "already_narrated", target, would_update: [],
        timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
        model: options.globals.model, dry_run: options.dryRun === true,
      });
    }

    const contextStarted = clockMs();
    const loaded = yield* tryCatch(
      fromSync(() => {
        const input = (options.loadCondenseInput
          ?? ((workerStateId) => loadWorkerCondenseInput(options.orchestratorStore.db, workerStateId)))(row.worker_state_id);
        submissions = storedSubmissions(store, row.id);
        return { ok: true as const, input };
      }),
      (error) => Effect.succeed({ ok: false as const, error }),
    );
    if (!loaded.ok) {
      contextMs = clockMs() - contextStarted;
      return yield* finish({
        worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "skipped",
        skip_reason: "no_worker_state", error: errorMessage(loaded.error), target, would_update: [],
        timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
        model: options.globals.model, dry_run: options.dryRun === true,
      });
    }
    const input = loaded.input;
    contextMs = clockMs() - contextStarted;
    const digest = { run: row, submissions, checkpoints: input.checkpoints };
    if (!input.transcripts.some((transcript) => transcript.exists && transcript.path !== null && existsSync(transcript.path))) {
      return yield* finish({
        worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "skipped",
        skip_reason: "no_transcript", target, digest, would_update: [],
        timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
        model: options.globals.model, dry_run: options.dryRun === true,
      });
    }

    let attempts: 1 | 2 = 1;
    const modelStarted = clockMs();
    const modelErrors: string[] = [];
    let modelled: { narrative: WorkerSummaryNarrative; wouldUpdate: RenarrateWouldUpdate[] } | undefined;
    while (modelled === undefined) {
      const step = yield* tryCatch(
        modelNarrative(row, submissions, input, options).pipe(
          Effect.flatMap((narrative) => updateRows(submissions, narrative).pipe(
            Effect.mapError(validationError),
            Effect.map((wouldUpdate) => ({ ok: true as const, narrative, wouldUpdate })),
          )),
        ),
        (error) => Effect.succeed({ ok: false as const, error }),
      );
      if (step.ok) {
        modelled = { narrative: step.narrative, wouldUpdate: step.wouldUpdate };
        break;
      }
      modelErrors.push(errorMessage(step.error));
      if (!(step.error instanceof NarrativeValidationError) || attempts === 2) {
        modelMs = clockMs() - modelStarted;
        return yield* finish({
          worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "skipped",
          skip_reason: "model_failure", error: modelErrors.join("\n"), attempts,
          target, digest, would_update: [],
          timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
          model: options.globals.model, dry_run: options.dryRun === true,
        });
      }
      attempts = 2;
    }
    const { narrative, wouldUpdate } = modelled;
    modelMs = clockMs() - modelStarted;
    const writeStarted = clockMs();
    let racedWithExisting = false;
    if (options.dryRun !== true) {
      // Kept sync: the existence check, the submission updates and the narrative insert share one BEGIN IMMEDIATE.
      yield* fromSync(() => immediateTransaction(store.db, () => {
        const current = store.db.query<{ worker_run_id: string }, [string]>(
          "SELECT worker_run_id FROM run_narrative WHERE worker_run_id = ?",
        ).get(row.id);
        if (current) {
          racedWithExisting = true;
          return;
        }
        const update = store.db.query("UPDATE submission SET description = ? WHERE id = ?");
        for (const item of wouldUpdate) update.run(item.description, item.id);
        insertRunNarrative(store, {
          workerRunId: row.id,
          summary: narrative.run.summary,
          notableObservations: narrative.notable_observations,
          narrative,
          producedBy: "backfill",
          createdAt: now(),
        });
      }));
    }
    writeMs = clockMs() - writeStarted;
    if (racedWithExisting) {
      return yield* finish({
        worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "skipped",
        skip_reason: "already_narrated", target, digest, narrative, would_update: wouldUpdate, attempts,
        timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
        model: options.globals.model, dry_run: false,
      });
    }
    return yield* finish({
      worker_run_id: row.id, worker_state_id: row.worker_state_id, status: "completed",
      target, digest, narrative, would_update: wouldUpdate, attempts,
      timings: timings(startedAt, startedMs, contextMs, modelMs, writeMs, now, clockMs),
      model: options.globals.model, dry_run: options.dryRun === true,
    });
  });

const validateOptions = (options: RenarrateRunOptions): Effect.Effect<void, RenarrateOptionsError> =>
  Effect.gen(function* () {
    if (options.runId.trim().length === 0) return yield* new RenarrateOptionsError({ message: "runId is required" });
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      return yield* new RenarrateOptionsError({ message: "concurrency must be a positive integer" });
    }
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
      return yield* new RenarrateOptionsError({ message: "limit must be a non-negative integer" });
    }
  });

function durationSummary(values: number[]): RenarrateDurationSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    mean: sorted.length === 0 ? 0 : total / sorted.length,
    p50: sorted[Math.floor((sorted.length - 1) / 2)] ?? 0,
  };
}

export function runRenarrate(
  store: KnowledgeStoreHandle,
  options: RenarrateRunOptions,
): Promise<RenarrateSummary> {
  return runPromise(runRenarrateEffect(store, options));
}

export const runRenarrateEffect = (
  store: KnowledgeStoreHandle,
  options: RenarrateRunOptions,
): Effect.Effect<RenarrateSummary, RenarrateOptionsError | Rejected> =>
  Effect.gen(function* () {
    yield* validateOptions(options);
    const clockMs = options.clockMs ?? Date.now;
    const startedMs = clockMs();
    const population = yield* fromSync(() => selectRenarratePopulation(store, options));
    const stopFile = options.stopFile ?? resolve(options.globals.stateDir, "knowledge_v2", "renarrate", `${options.runId}.stop`);
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    const skipReasons: Record<RenarrateSkipReason, number> = {
      already_narrated: 0, no_worker_state: 0, no_transcript: 0, model_failure: 0,
    };
    let nextIndex = 0;
    let passesRun = 0;
    let completed = 0;
    let skipped = 0;
    let stopped = false;
    const passDurations: number[] = [];
    const claim = (): RenarratePopulationRow | undefined => {
      if (stopped || nextIndex >= population.length) return undefined;
      if (existsSync(stopFile)) {
        stopped = true;
        return undefined;
      }
      const row = population[nextIndex];
      nextIndex += 1;
      return row;
    };
    const failedPass = (row: RenarratePopulationRow, passStarted: number, error: unknown): Effect.Effect<RenarratePassResult> =>
      Effect.gen(function* () {
        const now = options.now ?? (() => new Date().toISOString());
        const directory = runDirectory(options.globals.stateDir, options.runId);
        const artifactPath = resolve(directory, `${slug(row.id)}.json`);
        const artifact: RenarratePassArtifact = {
          worker_run_id: row.id,
          worker_state_id: row.worker_state_id,
          status: "skipped",
          skip_reason: "model_failure",
          error: errorMessage(error),
          target: { id: row.target_id, stable_key: row.target_stable_key },
          would_update: [],
          timings: {
            startedAt: now(),
            endedAt: now(),
            contextMs: 0,
            modelMs: 0,
            writeMs: 0,
            wallMs: clockMs() - passStarted,
          },
          model: options.globals.model,
          dry_run: options.dryRun === true,
        };
        // Keep the lane alive so later rows run and summary.json still gets its write attempt.
        yield* tryCatch(
          Effect.gen(function* () {
            yield* fromPromise(() => mkdir(directory, { recursive: true }));
            yield* fromPromise(() => writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8"));
          }),
          () => Effect.void,
        );
        return { artifact, artifactPath };
      });
    const lane: Effect.Effect<void> = Effect.gen(function* () {
      for (;;) {
        const row = claim();
        if (row === undefined) return;
        const passStarted = clockMs();
        passesRun += 1;
        const result = yield* tryCatch(runRenarratePassEffect(store, row, options), (error) => failedPass(row, passStarted, error));
        if (result.artifact.status === "completed") completed += 1;
        else {
          skipped += 1;
          if (result.artifact.skip_reason) skipReasons[result.artifact.skip_reason] += 1;
        }
        passDurations.push(clockMs() - passStarted);
      }
    });
    yield* Effect.all(Array.from({ length: Math.min(concurrency, Math.max(1, population.length)) }, () => lane), { concurrency: "unbounded", discard: true });
    const summary: RenarrateSummary = {
      runId: options.runId,
      dryRun: options.dryRun === true,
      population: population.length,
      passesRun,
      completed,
      skipped,
      skipReasons,
      stopped,
      wallMs: clockMs() - startedMs,
      perPassMs: durationSummary(passDurations),
    };
    const directory = runDirectory(options.globals.stateDir, options.runId);
    yield* fromPromise(() => mkdir(directory, { recursive: true }));
    yield* fromPromise(() => writeFile(resolve(directory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8"));
    yield* Console.log(JSON.stringify(summary));
    return summary;
  });
