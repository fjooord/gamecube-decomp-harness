import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  agentSharedStateEnrichmentPath,
  gameSharedToolDataRoot,
  knowledgeCuratorEnrichmentPath,
  packageRoot,
  resourceGraphDbPath,
  sourceDataRoot,
  sourceRoot,
  toolsRoot,
} from "@server/core/knowledge/paths";
import {
  curateKnowledgeEnrichments,
  defaultGraphSources,
  fileGraphCard,
  graphDbExists,
  graphStats,
  openKnowledgeGraph,
  readSourceRegistry,
  readSourceRegistryEntries,
  readToolRegistry,
  readToolRegistryEntries,
  rebuildKnowledgeGraph,
  searchKnowledgeGraph,
} from "@server/core/knowledge";
import { importAgentSharedStateLessonsEffect } from "@server/core/knowledge/graph/builders/agent-shared-state.js";
import { rebuildKnowledgeGraphEffect, type RebuildKnowledgeGraphOptions } from "@server/core/knowledge/graph/builders/rebuild.js";
import { resolveRegisteredToolEffect, type ToolRuntimeContext } from "@server/core/tools/resolver";
import { STATE_MIGRATION_MODE_ENV } from "@server/core/orchestrator-state/storage/store.js";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { createOrchestratorStateOrm, type StateStore } from "@server/core/orchestrator-state";
import { completionHoldRefs, steeringCompletionHolds } from "@server/core/harness-runtime/phases/pr/checkpoint/completion-index.js";
import { steeringGateActive } from "@server/core/tools/steering-gate.js";
import type { UnverifiedFunctionRef } from "@server/core/knowledge/graph/builders/code-graph.js";
import type { UnitKeyGame } from "@server/core/harness-runtime/run-state/unit-key.js";
import type { ResolvedGame } from "@server/core/game-registry/resolver.js";
import { booleanArg, numberArg, stringArg } from "@server/core/game-registry/runtime-options.js";
import { processEnvWith } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { fromPromise, fromSync, reason, runPromise } from "@server/core/shared/run";
import { Config, Console, Data, Effect, Option, Schema } from "effect"

export const SpawnSummary = Schema.Struct({
  tool: Schema.mutableKey(Schema.optional(Schema.String)),
  command: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  exit_code: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String),
  skipped: Schema.mutableKey(Schema.optional(Schema.Boolean)),
  failed: Schema.mutableKey(Schema.optional(Schema.Boolean)),
  reason: Schema.mutableKey(Schema.optional(Schema.String)),
  error: Schema.mutableKey(Schema.optional(Schema.String)),
  repo_root: Schema.mutableKey(Schema.optional(Schema.String)),
  fallback_reason: Schema.mutableKey(Schema.optional(Schema.String)),
  duration_ms: Schema.mutableKey(Schema.optional(Schema.Number))
})
export type SpawnSummary = typeof SpawnSummary.Type

export const KnowledgeMaintenanceProgressEvent = Schema.Struct({
  stage: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(Schema.Literals(["started", "finished", "skipped", "error"])),
  tool: Schema.mutableKey(Schema.optional(Schema.String)),
  command: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.String)))),
  repo_root: Schema.mutableKey(Schema.optional(Schema.String)),
  reason: Schema.mutableKey(Schema.optional(Schema.String)),
  exit_code: Schema.mutableKey(Schema.optional(Schema.Number)),
  duration_ms: Schema.mutableKey(Schema.optional(Schema.Number)),
  summary: Schema.mutableKey(Schema.optional(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  error: Schema.mutableKey(Schema.optional(Schema.String)),
  created_at: Schema.mutableKey(Schema.String)
})
export type KnowledgeMaintenanceProgressEvent = typeof KnowledgeMaintenanceProgressEvent.Type

export type KnowledgeMaintenanceProgress = (event: KnowledgeMaintenanceProgressEvent) => void | Promise<void>;

export interface KnowledgeMaintenanceOptions {
  progress?: KnowledgeMaintenanceProgress;
  stateStore?: StateStore;
  rebuildInProcess?: boolean;
  rebuildSpawn?: typeof Bun.spawn;
  rebuildGraph?: typeof rebuildKnowledgeGraph;
}

/** A knowledge job's subprocess (graph rebuild, tool runner, tool index build, PR postmortem index) failed or timed out. */
export class KnowledgeCommandFailed extends Data.TaggedError("KnowledgeCommandFailed")<{ readonly message: string }> {}

/** A knowledge CLI job was called without an argument it needs. */
export class KnowledgeArgumentMissing extends Data.TaggedError("KnowledgeArgumentMissing")<{ readonly message: string }> {}

/** `kg-smoke --strict` found a source or tool that is not ready. */
export class KnowledgeSmokeFailed extends Data.TaggedError("KnowledgeSmokeFailed")<{ readonly message: string }> {}

type CliArgs = Map<string, string | true>;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A spawned process's stdout and stderr text and its exit code, once it exits. */
const processOutput = (proc: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number> }) =>
  fromPromise(() => Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]));

const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

/** Open the graph database for `use`, and close it after. */
const withKnowledgeGraph = <A, E>(dbPath: string, use: (store: ReturnType<typeof openKnowledgeGraph>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => openKnowledgeGraph(dbPath)),
    use,
    (store) => Effect.sync(() => store.db.close()),
  );

function summarizeProgressResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    return {
      count: value.length,
      tools: value.map((item) => (item && typeof item === "object" ? String((item as Record<string, unknown>).tool ?? "") : "")).filter(Boolean),
      failed: value.filter((item) => item && typeof item === "object" && (item as Record<string, unknown>).failed).length,
      skipped: value.filter((item) => item && typeof item === "object" && (item as Record<string, unknown>).skipped).length,
    };
  }
  const record = value as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ["tool", "exit_code", "skipped", "failed", "reason", "repo_root", "fallback_reason", "output_path", "graph_db"]) {
    if (record[key] !== undefined) summary[key] = record[key];
  }
  if (Array.isArray(record.indexed_sources)) summary.indexed_sources = record.indexed_sources;
  if (Array.isArray(record.skipped_sources)) summary.skipped_sources = record.skipped_sources;
  if (record.stats && typeof record.stats === "object") summary.stats = record.stats;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

const reportKnowledgeProgress = (
  options: KnowledgeMaintenanceOptions | undefined,
  event: Omit<KnowledgeMaintenanceProgressEvent, "created_at">,
) => Effect.gen(function* () {
  const payload = { ...event, created_at: new Date().toISOString() };
  const detail = [payload.tool ? `tool=${payload.tool}` : "", payload.reason ? `reason=${payload.reason}` : "", payload.exit_code !== undefined ? `exit=${payload.exit_code}` : ""]
    .filter(Boolean)
    .join(" ");
  yield* Console.error(`[kg] ${payload.stage} ${payload.status}${detail ? ` (${detail})` : ""}`);
  const progress = options?.progress;
  if (progress) yield* fromPromise(() => progress(payload));
});

/** Run one maintenance step between a started and a finished (or skipped, or error) progress report. */
const runKnowledgeStep = <T, E>(
  options: KnowledgeMaintenanceOptions | undefined,
  stage: string,
  detail: Omit<KnowledgeMaintenanceProgressEvent, "stage" | "status" | "created_at">,
  work: Effect.Effect<T, E>,
) => Effect.gen(function* () {
  const startedAt = Date.now();
  yield* reportKnowledgeProgress(options, { stage, status: "started", ...detail });
  const step = Effect.gen(function* () {
    const result = yield* work;
    const record = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
    const status = record?.skipped ? "skipped" : "finished";
    yield* reportKnowledgeProgress(options, {
      stage,
      status,
      ...detail,
      duration_ms: Date.now() - startedAt,
      summary: summarizeProgressResult(result),
      reason: status === "skipped" ? String(record?.reason ?? detail.reason ?? "") : detail.reason,
      exit_code: typeof record?.exit_code === "number" ? Number(record.exit_code) : detail.exit_code,
    });
    return result;
  });
  return yield* step.pipe(Effect.tapCause((cause) => reportKnowledgeProgress(options, {
    stage,
    status: "error",
    ...detail,
    duration_ms: Date.now() - startedAt,
    error: errorMessage(reason(cause)),
  })));
});

const kgSourcesEffect = Effect.suspend(() => printJson({
  sources: readSourceRegistry(),
  source_registry: readSourceRegistryEntries(),
  tools: readToolRegistry(),
}));

export function kgSources(): Promise<void> {
  return runPromise(kgSourcesEffect);
}

const kgStatusEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
  const exists = graphDbExists(dbPath);
  const payload: Record<string, unknown> = {
    game: globals.game
      ? {
          id: globals.game.gameId,
          display_name: globals.game.displayName,
          kind: globals.game.kind,
          repo_root: globals.game.repoRoot,
          state_dir: globals.game.stateDir,
        }
      : null,
    graph_db: dbPath,
    graph_db_exists: exists,
    sources: readSourceRegistry().map((source) => ({
      id: source.id,
      kind: source.kind,
      section: source.section,
      access_modes: source.access_modes ?? [],
      title: source.title,
    })),
    tools: readToolRegistry().map((tool) => ({ id: tool.id, title: tool.title, category: tool.category, path: tool.path })),
  };
  if (exists) payload.stats = yield* withKnowledgeGraph(dbPath, (store) => Effect.sync(() => graphStats(store)));
  yield* printJson(payload);
});

export function kgStatus(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgStatusEffect(globals, args));
}

const kgSmokeEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = yield* ensureGraphReady(globals, args);
  const sources = yield* withKnowledgeGraph(dbPath, (store) => Effect.sync(() => readSourceRegistry().map((source) => {
    const versionCount = countRows(store, "SELECT COUNT(*) AS count FROM resource_versions WHERE source_id = ?", source.id);
    const chunkCount = countRows(store, "SELECT COUNT(*) AS count FROM search_chunks WHERE source_id = ?", source.id);
    return {
      id: source.id,
      title: source.title,
      section: source.section,
      access_modes: source.access_modes ?? [],
      versions: versionCount,
      search_chunks: chunkCount,
      ready: versionCount > 0 && chunkCount > 0,
    };
  })));
  const toolContext = knowledgeToolContext(globals);
  const statuses = yield* Effect.forEach(readToolRegistry(), (tool) => toolStatus(tool, toolContext), { concurrency: "unbounded" });
  const tools = statuses.map((tool) => ({ ...tool, ready: toolLiveReady(tool) }));
  const payload = {
    graph_db: dbPath,
    generated_at: new Date().toISOString(),
    sources,
    tools,
    ready: sources.every((source) => source.ready) && tools.every((tool) => tool.ready),
  };
  if (booleanArg(args, "--strict") && !payload.ready) {
    return yield* new KnowledgeSmokeFailed({ message: `Knowledge smoke failed:\n${JSON.stringify(payload, null, 2)}` });
  }
  yield* printJson(payload);
});

export function kgSmoke(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgSmokeEffect(globals, args));
}

function toolLiveReady(tool: Record<string, unknown>): boolean {
  const mode = String(tool.operation_mode ?? tool.status ?? "");
  if (mode === "tool_local_impl") return toolLocalImplReady(tool);
  if (mode === "native_api_v1") return String(tool.status) === "ok";
  const incompleteMode =
    mode.includes("fallback") || mode.includes("index_backed") || mode.includes("scaffold") || mode.includes("dependency");
  return Boolean(tool.available) && Boolean(tool.runner_available) && Boolean(tool.runner_smoke_passed) && !incompleteMode;
}

function toolLocalImplReady(tool: Record<string, unknown>): boolean {
  return (
    String(tool.status) === "ok" &&
    Boolean(tool.repo_root_exists) &&
    Boolean(tool.looks_like_project_repo) &&
    Boolean(tool.tool_impl_root_exists) &&
    pathStatusListReady(tool.scripts) &&
    pathStatusListReady(tool.required_paths) &&
    (tool.libclang_available === undefined || Boolean(tool.libclang_available))
  );
}

function pathStatusListReady(value: unknown): boolean {
  if (!Array.isArray(value)) return true;
  return value.every((item) => Boolean((item as Record<string, unknown>).exists));
}

const kgRebuildGraphEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
  const sources = sourceListArg(args);
  const enrichmentPath = stringArg(args, "--agent-state-enrichment", agentSharedStateEnrichmentPath());
  const curatorPath = stringArg(args, "--knowledge-curator-enrichment", knowledgeCuratorEnrichmentPath());
  const repoRoot = knowledgeRepoRoot(globals);
  const payload = yield* rebuildKnowledgeGraphEffect({
    repoRoot,
    ...gameGraphInputs(globals),
    ...graphVerificationInputs(globals),
    dbPath,
    sources,
    agentStateEnrichmentPath: enrichmentPath,
    knowledgeCuratorEnrichmentPath: curatorPath,
  });
  yield* printJson(payload);
});

export function kgRebuildGraph(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgRebuildGraphEffect(globals, args));
}

const runKnowledgeGraphRebuildEffect = (
  globals: GlobalArgs,
  args: CliArgs,
  options: KnowledgeMaintenanceOptions = {},
) => Effect.gen(function* () {
  const repoRoot = knowledgeRepoRoot(globals);
  const dbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
  const sources = sourceListArg(args);
  const agentStateEnrichmentPath = stringArg(args, "--agent-state-enrichment", agentSharedStateEnrichmentPath());
  const curatorEnrichmentPath = stringArg(args, "--knowledge-curator-enrichment", knowledgeCuratorEnrichmentPath());
  if (options.rebuildInProcess || booleanArg(args, "--rebuild-in-process")) {
    const input: RebuildKnowledgeGraphOptions = {
      repoRoot,
      ...gameGraphInputs(globals),
      ...graphVerificationInputs(globals, options.stateStore),
      dbPath,
      sources,
      agentStateEnrichmentPath,
      knowledgeCuratorEnrichmentPath: curatorEnrichmentPath,
    };
    const rebuildGraph = options.rebuildGraph;
    return yield* (rebuildGraph ? fromSync(() => rebuildGraph(input)) : rebuildKnowledgeGraphEffect(input));
  }

  const command = [
    "bun",
    "apps/server/src/job-runner.ts",
    "kg-rebuild-graph",
    "--repo-root",
    repoRoot,
    "--graph-db",
    dbPath,
    "--sources",
    sources.join(","),
    "--agent-state-enrichment",
    agentStateEnrichmentPath,
    "--knowledge-curator-enrichment",
    curatorEnrichmentPath,
    "--rebuild-in-process",
  ];
  const gameId = globals.game?.gameId ?? globals.gameId;
  // The child reads the active verification state from this run's state dir, not the game's default one.
  if (gameId) command.splice(3, 0, "--game", gameId, "--state-dir", globals.stateDir);
  const spawn = options.rebuildSpawn ?? Bun.spawn;
  const proc = yield* fromSync(() => spawn(command, {
    cwd: packageRoot(),
    env: processEnvWith({ [STATE_MIGRATION_MODE_ENV]: "verify" }),
    stdout: "pipe",
    stderr: "pipe",
  }));
  const [stdout, stderr, exitCode] = yield* processOutput(proc);
  if (stdout.trim()) yield* Console.error(`[kg] rebuild_graph stdout\n${stdout.trimEnd()}`);
  if (stderr.trim()) yield* Console.error(`[kg] rebuild_graph stderr\n${stderr.trimEnd()}`);
  if (exitCode !== 0) {
    return yield* new KnowledgeCommandFailed({ message: `Knowledge graph rebuild failed (${exitCode}): ${command.join(" ")}\n${stderr || stdout}` });
  }
  return yield* fromSync((): Record<string, unknown> => JSON.parse(stdout)).pipe(
    Effect.orElseSucceed((): Record<string, unknown> => ({ command, exit_code: exitCode, stdout, stderr })),
  );
});

export function runKnowledgeGraphRebuild(
  globals: GlobalArgs,
  args: CliArgs,
  options: KnowledgeMaintenanceOptions = {},
): Promise<Record<string, unknown>> {
  return runPromise(runKnowledgeGraphRebuildEffect(globals, args, options));
}

const kgImportAgentStateEffect = (args: CliArgs) => Effect.gen(function* () {
  const inputPath = stringArg(args, "--input", "agent_state-shared.db");
  const outputPath = stringArg(args, "--output", agentSharedStateEnrichmentPath());
  yield* printJson(yield* importAgentSharedStateLessonsEffect({ inputPath, outputPath }));
});

export function kgImportAgentState(args: CliArgs): Promise<void> {
  return runPromise(kgImportAgentStateEffect(args));
}

const runKnowledgeMaintenanceEffect = (globals: GlobalArgs, args: CliArgs, options: KnowledgeMaintenanceOptions = {}) => Effect.gen(function* () {
  const repoRoot = knowledgeRepoRoot(globals);
  yield* reportKnowledgeProgress(options, { stage: "knowledge_maintenance", status: "started", repo_root: repoRoot });
  const startedAt = Date.now();
  const maintain = Effect.gen(function* () {
    const prIndex = yield* runKnowledgeStep(options, "pr_index", { repo_root: repoRoot },
      booleanArg(args, "--no-pr-index") ? Effect.succeed(skipSummary("pr_index", "--no-pr-index")) : runPrPostmortemIndex(globals, args),
    );
    const toolContext = knowledgeToolContext(globals);
    const toolRunners = yield* runKnowledgeStep(options, "tool_runners", { repo_root: toolContext.repoRoot },
      booleanArg(args, "--no-tool-runners") ? Effect.succeed([skipSummary("tool_runners", "--no-tool-runners")]) : runToolRunners(toolContext, options),
    );
    const toolIndexes = yield* runKnowledgeStep(options, "tool_indexes", { repo_root: toolContext.repoRoot },
      booleanArg(args, "--no-tool-index") ? Effect.succeed(skipSummary("tool_indexes", "--no-tool-index")) : runToolIndexes(toolContext, options),
    );
    const curator = yield* runKnowledgeStep(options, "curator_enrichment", { repo_root: repoRoot }, Effect.sync(() =>
      curateKnowledgeEnrichments({
        repoRoot,
        stateDir: globals.stateDir,
        stateStore: options.stateStore,
        outputPath: stringArg(args, "--knowledge-curator-enrichment", knowledgeCuratorEnrichmentPath()),
        runId: stringArg(args, "--run-id", ""),
        workerLimit: numberArg(args, "--worker-limit", 250),
        prLimit: positiveLimitArg(args, "--pr-limit", 500),
        includeStalled: !booleanArg(args, "--progress-only"),
      })),
    );
    const rebuild = yield* runKnowledgeStep(options, "rebuild_graph", { repo_root: repoRoot, command: ["rebuildKnowledgeGraph"] },
      booleanArg(args, "--no-rebuild")
        ? Effect.succeed<Record<string, unknown>>({ skipped: true, reason: "--no-rebuild" })
        : runKnowledgeGraphRebuildEffect(globals, args, options),
    );
    const result = {
      generated_at: new Date().toISOString(),
      pr_index: prIndex,
      tool_runners: toolRunners,
      tool_indexes: toolIndexes,
      curator,
      rebuild,
    };
    yield* reportKnowledgeProgress(options, {
      stage: "knowledge_maintenance",
      status: "finished",
      repo_root: repoRoot,
      duration_ms: Date.now() - startedAt,
      summary: summarizeProgressResult(rebuild),
    });
    return result;
  });
  return yield* maintain.pipe(Effect.tapCause((cause) => reportKnowledgeProgress(options, {
    stage: "knowledge_maintenance",
    status: "error",
    repo_root: repoRoot,
    duration_ms: Date.now() - startedAt,
    error: errorMessage(reason(cause)),
  })));
});

export function runKnowledgeMaintenance(globals: GlobalArgs, args: CliArgs, options: KnowledgeMaintenanceOptions = {}): Promise<Record<string, unknown>> {
  return runPromise(runKnowledgeMaintenanceEffect(globals, args, options));
}

export function knowledgeRunnerPlan(): Array<{ toolId: string; script: string; timeoutMs?: number | undefined }> {
  const registryEntries = readToolRegistryEntries();
  return readToolRegistry().flatMap((tool, index) => {
    const entry = registryEntries[index] as ({ knowledge_runner?: unknown; knowledge_runner_timeout_ms?: unknown } & Record<string, unknown>) | undefined;
    if (typeof entry?.knowledge_runner !== "string") return [];
    const configuredTimeout = entry.knowledge_runner_timeout_ms;
    const timeoutMs = typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : undefined;
    return [{ toolId: tool.id, script: entry.knowledge_runner, timeoutMs }];
  });
}

export interface ToolRunnerParams {
  toolId: string;
  command: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  repoRoot: string;
  fallbackReason?: string | undefined;
  timeoutMs?: number | undefined;
  blocksOnFailure: boolean;
  spawn?: typeof Bun.spawn;
}

const executeToolRunnerEffect = (params: ToolRunnerParams) => Effect.gen(function* () {
  const startedAt = Date.now();
  const spawn = params.spawn ?? Bun.spawn;
  const proc = yield* fromSync(() => spawn(params.command, {
    cwd: params.cwd,
    env: params.env,
    stdout: "pipe",
    stderr: "pipe",
  }));
  const output = processOutput(proc);
  const timeoutMs = params.timeoutMs;
  let timedOut = false;
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const exited = yield* fromPromise(() => proc.exited).pipe(Effect.timeoutOption(timeoutMs));
    timedOut = Option.isNone(exited);
    if (timedOut) proc.kill();
  }
  const [stdout, stderr, exitCode] = yield* output;
  const summary: SpawnSummary = {
    tool: params.toolId,
    command: params.command,
    exit_code: exitCode,
    stdout,
    stderr,
    repo_root: params.repoRoot,
    fallback_reason: params.fallbackReason,
    duration_ms: Date.now() - startedAt,
  };
  if (timedOut) {
    const error = `timed out after ${params.timeoutMs}ms`;
    if (params.blocksOnFailure) return yield* new KnowledgeCommandFailed({ message: `Tool runner timed out for ${params.toolId}: ${error}` });
    return { ...summary, failed: true, reason: "tool_runner_timeout", error };
  }
  if (exitCode !== 0) {
    const error = stderr || stdout || `command exited ${exitCode}`;
    if (params.blocksOnFailure) {
      return yield* new KnowledgeCommandFailed({ message: `Tool runner failed for ${params.toolId} (${exitCode}): ${params.command.join(" ")}\n${error}` });
    }
    return { ...summary, failed: true, reason: "non_blocking_tool_runner_failed", error };
  }
  return summary;
});

export function executeToolRunner(params: ToolRunnerParams): Promise<SpawnSummary> {
  return runPromise(executeToolRunnerEffect(params));
}

const runToolRunners = (context: ToolRuntimeContext, options: KnowledgeMaintenanceOptions = {}) => Effect.suspend(() => {
  const configuredRunners = knowledgeRunnerPlan();
  const runnerListFallbackReason = configuredRunners.length === 0 ? "tool_registry_has_no_knowledge_runners" : undefined;
  const runners: Array<{ toolId: string; script: string; timeoutMs?: number | undefined }> = configuredRunners.length > 0
    ? configuredRunners
    : [
        { toolId: "ghidra", script: "export_xrefs.py" },
        { toolId: "opseq", script: "extract_opcode_sequences.py" },
        { toolId: "mismatch_db", script: "analyze_objdiff_mismatches.py" },
        // No mwcc_debug probe: it runs mwcceppc.exe under Wine, and the host never runs the compiler.
      ];
  return Effect.forEach(runners, ({ toolId, script: scriptName, timeoutMs }) => Effect.gen(function* () {
    const resolved = yield* resolveRegisteredToolEffect(context, toolId);
    const repo = toolRunnerRepoRoot(context, toolId);
    const repoRoot = repo.repoRoot;
    const fallbackReason = [repo.fallbackReason, runnerListFallbackReason].filter(Boolean).join("; ") || undefined;
    const command = ["python3", resolve(resolved.toolRoot, "runners", scriptName), "--repo-root", repoRoot];
    return yield* runKnowledgeStep(options, "tool_runner", { tool: toolId, command, repo_root: repoRoot, reason: fallbackReason },
      resolved.enabled === false
        ? Effect.succeed<SpawnSummary>({ tool: toolId, command, exit_code: 0, stdout: "", stderr: "", skipped: true, reason: "tool_binding_disabled", repo_root: repoRoot })
        : executeToolRunnerEffect({
            toolId,
            command,
            cwd: packageRoot(),
            env: processEnvWith(resolved.env),
            repoRoot,
            fallbackReason,
            timeoutMs,
            blocksOnFailure: toolBlocksOnFailure(toolId),
          }),
    );
  }), { concurrency: "unbounded" });
});

function toolRunnerRepoRoot(context: ToolRuntimeContext, toolId: string): { repoRoot: string; fallbackReason?: string } {
  const requested = context.repoRoot ?? context.game?.repoRoot ?? "";
  if (toolId !== "opseq") return { repoRoot: requested };
  const candidates = [requested, context.game?.repoRoot ?? ""].filter((value, index, values) => value && values.indexOf(value) === index);
  const withAsm = candidates.find(hasOpseqBuildArtifacts);
  if (withAsm && withAsm !== requested) {
    return {
      repoRoot: withAsm,
      fallbackReason: "requested_repo_root_missing_build_GALE01_asm",
    };
  }
  return { repoRoot: requested };
}

function hasOpseqBuildArtifacts(repoRoot: string): boolean {
  return Boolean(repoRoot) && existsSync(resolve(repoRoot, "build/GALE01/asm")) && existsSync(resolve(repoRoot, "build/GALE01/report.json"));
}

function toolBlocksOnFailure(toolId: string): boolean {
  const tool = readToolRegistry().find((entry) => entry.id === toolId) as ({ blocks_on_failure?: unknown; blocksOnFailure?: unknown } & Record<string, unknown>) | undefined;
  return tool?.blocks_on_failure === true || tool?.blocksOnFailure === true;
}

const runToolIndexes = (context: ToolRuntimeContext, options: KnowledgeMaintenanceOptions = {}) => Effect.gen(function* () {
  const repoRoot = context.repoRoot ?? "";
  const resolved = yield* resolveRegisteredToolEffect(context, "ghidra");
  const script = resolve(toolsRoot(), "build_tool_indexes.py");
  const command = ["python3", script, "--repo-root", repoRoot];
  return yield* runKnowledgeStep(options, "tool_index_build", { command, repo_root: repoRoot }, Effect.gen(function* () {
    const proc = yield* fromSync(() => Bun.spawn(command, {
      cwd: packageRoot(),
      env: processEnvWith(resolved.env),
      stdout: "pipe",
      stderr: "pipe",
    }));
    const [stdout, stderr, exitCode] = yield* processOutput(proc);
    if (exitCode !== 0) {
      return yield* new KnowledgeCommandFailed({ message: `Tool index build failed (${exitCode}): ${command.join(" ")}\n${stderr || stdout}` });
    }
    return { command, exit_code: exitCode, stdout, stderr } satisfies SpawnSummary;
  }));
});

const kgMaintainEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  yield* printJson(yield* runKnowledgeMaintenanceEffect(globals, args));
});

export function kgMaintain(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgMaintainEffect(globals, args));
}

const kgSearchEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = yield* ensureGraphReady(globals, args);
  const query = stringArg(args, "--query", "");
  if (!query) return yield* new KnowledgeArgumentMissing({ message: "kg-search requires --query" });
  const sourceId = stringArg(args, "--source", stringArg(args, "--resource", ""));
  const limit = numberArg(args, "--limit", 10);
  yield* withKnowledgeGraph(dbPath, (store) => Effect.gen(function* () {
    const results = searchKnowledgeGraph(store, {
      query,
      sourceId: sourceId || undefined,
      limit,
    });
    yield* printJson({ graph_db: dbPath, query, source: sourceId || null, results });
  }));
});

export function kgSearch(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgSearchEffect(globals, args));
}

const kgFileCardEffect = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = yield* ensureGraphReady(globals, args);
  const sourcePath = stringArg(args, "--source", "");
  if (!sourcePath) return yield* new KnowledgeArgumentMissing({ message: "kg-file-card requires --source <source_path>" });
  yield* withKnowledgeGraph(dbPath, (store) => printJson(fileGraphCard(store, sourcePath, graphVerificationInputs(globals))));
});

export function kgFileCard(globals: GlobalArgs, args: CliArgs): Promise<void> {
  return runPromise(kgFileCardEffect(globals, args));
}

const ensureGraphReady = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const dbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
  const shouldRebuild = booleanArg(args, "--rebuild") || !graphDbExists(dbPath);
  const enrichmentPath = stringArg(args, "--agent-state-enrichment", agentSharedStateEnrichmentPath());
  const curatorPath = stringArg(args, "--knowledge-curator-enrichment", knowledgeCuratorEnrichmentPath());
  if (shouldRebuild) {
    yield* rebuildKnowledgeGraphEffect({
      repoRoot: knowledgeRepoRoot(globals),
      ...graphVerificationInputs(globals),
      dbPath,
      sources: defaultGraphSources(),
      agentStateEnrichmentPath: enrichmentPath,
      knowledgeCuratorEnrichmentPath: curatorPath,
    });
  }
  return dbPath;
});

function knowledgeRepoRoot(globals: GlobalArgs): string {
  return globals.repoRoot;
}

function knowledgeToolContext(globals: GlobalArgs): ToolRuntimeContext {
  return {
    ...(globals.game === undefined ? {} : { game: globals.game }),
    repoRoot: globals.repoRoot,
    stateDir: globals.stateDir,
  };
}

/** The kernel database the PR postmortem index records its agent runs in, when one is configured. */
const kernelDatabasePathEnv = Effect.gen(function* () {
  const primary = Option.getOrUndefined(yield* Config.option(Config.String("ORCH_AGENT_KERNEL_DB_PATH")));
  return primary ?? Option.getOrUndefined(yield* Config.option(Config.String("AGENT_KERNEL_DB_PATH")));
});

const runPrPostmortemIndex = (globals: GlobalArgs, args: CliArgs) => Effect.gen(function* () {
  const script = resolve(sourceRoot("past_prs"), "commands/build_pr_postmortems.py");
  const dumpRoot = stringArg(args, "--dump-root", sourceDataRoot("past_prs"));
  const libraryRoot = stringArg(args, "--library-root", resolve(sourceDataRoot("past_prs"), "library"));
  if (!existsSync(resolve(dumpRoot, "prs.json"))) {
    return {
      command: ["python3", script],
      exit_code: 0,
      stdout: "",
      stderr: "",
      skipped: true,
      reason: `missing PR dump index at ${resolve(dumpRoot, "prs.json")}`,
    } satisfies SpawnSummary;
  }
  const command = [
    "python3",
    script,
    "--dump-root",
    dumpRoot,
    "--library-root",
    libraryRoot,
    "--pending-only",
    "--complete-only",
    "--jobs",
    String(Math.max(1, Math.floor(numberArg(args, "--pr-jobs", 16)))),
    "--provider",
    globals.provider,
    "--model",
    globals.model,
    "--thinking",
    globals.thinkingLevel,
    "--orchestrator-state-dir",
    globals.stateDir,
  ];
  const runId = stringArg(args, "--run-id", "");
  if (runId) command.push("--orchestrator-run-id", runId);
  const gameId = globals.game?.gameId ?? globals.gameId;
  if (gameId) command.push("--orchestrator-project-id", gameId);
  const kernelDatabasePath = yield* kernelDatabasePathEnv;
  if (kernelDatabasePath) command.push("--orchestrator-kernel-db-path", kernelDatabasePath);
  if (globals.agentTimeoutSeconds && globals.agentTimeoutSeconds > 0) {
    command.push("--agent-timeout-seconds", String(Math.trunc(globals.agentTimeoutSeconds)));
  }
  const prLimit = Math.floor(numberArg(args, "--pr-limit", 0));
  if (prLimit > 0) command.push("--limit", String(prLimit));
  if (booleanArg(args, "--rerun-existing-prs")) command.push("--rerun-existing");
  const proc = yield* fromSync(() => Bun.spawn(command, {
    cwd: packageRoot(),
    stdout: "pipe",
    stderr: "pipe",
  }));
  const [stdout, stderr, exitCode] = yield* processOutput(proc);
  if (exitCode !== 0) {
    return yield* new KnowledgeCommandFailed({ message: `PR postmortem index failed (${exitCode}): ${command.join(" ")}\n${stderr || stdout}` });
  }
  return { command, exit_code: exitCode, stdout, stderr } satisfies SpawnSummary;
});

function skipSummary(commandName: string, reason: string): SpawnSummary {
  return { command: [commandName], exit_code: 0, stdout: "", stderr: "", skipped: true, reason };
}

function sourceListArg(args: CliArgs): string[] {
  const raw = stringArg(args, "--sources", defaultGraphSources().join(","));
  if (raw.trim() === "all") return defaultGraphSources();
  return raw
    .split(",")
    .map((source) => source.trim())
    .filter(Boolean);
}

function positiveLimitArg(args: CliArgs, name: string, fallback: number): number {
  const value = Math.floor(numberArg(args, name, fallback));
  return value <= 0 ? 1_000_000 : value;
}

function countRows(store: ReturnType<typeof openKnowledgeGraph>, sql: string, ...params: string[]): number {
  const row = store.db.query(sql).get(...params) as Record<string, unknown>;
  return Number(row.count ?? 0);
}

const toolStatus = (tool: { id: string; commands?: Record<string, string> }, context: ToolRuntimeContext) => Effect.gen(function* () {
  const resolved = yield* resolveRegisteredToolEffect(context, tool.id);
  const repo = toolRunnerRepoRoot(context, tool.id);
  const command = ["python3", resolve(resolved.apiRoot, "status.py")];
  if (tool.commands?.status?.includes("--repo-root")) command.push("--repo-root", repo.repoRoot);
  command.push("--json");
  const proc = yield* fromSync(() => Bun.spawn(command, {
    cwd: packageRoot(),
    env: processEnvWith(resolved.env),
    stdout: "pipe",
    stderr: "pipe",
  }));
  const [stdout, stderr, exitCode] = yield* processOutput(proc);
  if (exitCode !== 0) {
    return { id: tool.id, available: false, status: "failed", error: stderr || stdout } as Record<string, unknown>;
  }
  return yield* fromSync((): Record<string, unknown> => ({ id: tool.id, ...JSON.parse(stdout), fallback_reason: repo.fallbackReason })).pipe(
    Effect.orElseSucceed((): Record<string, unknown> => ({ id: tool.id, available: false, status: "unparseable", stdout })),
  );
});

/**
 * Steering-gated games: the functions with no completion credit in the
 * report the graph is built from, so the rebuilt graph never labels one done
 * or offers its file as complete reference evidence. That is every active
 * `unverified_match` and every latest rollback none of whose certifying revs
 * is an ancestor of the checkout's HEAD (the source and report revision,
 * `steeringCompletionHolds`); an unreadable HEAD clears no rollback.
 * Read from `stateStore` when the caller holds it, else from the run's state
 * dir opened read-only (never created, migrated or written); a state dir with
 * no database has recorded nothing. Melee and gate-off games: their state is
 * never read and the graph is built from the report alone. An unreadable
 * database throws: a graph that might call an unverified file complete is not
 * published. `game` matches the refs' short steering units to the report's
 * module-prefixed ones.
 */
export function graphVerificationInputs(globals: GlobalArgs, stateStore?: StateStore): { unverifiedMatches?: UnverifiedFunctionRef[]; game?: UnitKeyGame } {
  const game = globals.game;
  const steeringGate = game?.matching?.steeringGate;
  if (!game || !steeringGate || !steeringGateActive(steeringGate)) return {};
  const repoRoot = knowledgeRepoRoot(globals);
  const refs = (store: StateStore) => {
    const holds = steeringCompletionHolds(store, { gameId: game.gameId, steeringGate }, repoRoot);
    return completionHoldRefs(holds?.at(sourceRevision(repoRoot)));
  };
  if (stateStore) return { unverifiedMatches: refs(stateStore), game: unitKeyGame(game) };
  const dbPath = resolve(globals.stateDir, "orchestrator.sqlite");
  if (!existsSync(dbPath)) return { unverifiedMatches: [] };
  const db = new Database(dbPath, { readonly: true });
  try {
    return { unverifiedMatches: refs({ db, orm: createOrchestratorStateOrm(db), path: dbPath, stateDir: globals.stateDir }), game: unitKeyGame(game) };
  } finally {
    db.close();
  }
}

/** The game as unit keys read it: its id and the module prefixes its report puts on unit names. */
function unitKeyGame(game: ResolvedGame): UnitKeyGame {
  const prefixes = game.matching.unitModulePrefixes;
  return { gameId: game.gameId, matching: prefixes === undefined ? {} : { unitModulePrefixes: prefixes } };
}

/** The checkout's HEAD commit, or null when git cannot read it. */
function sourceRevision(repoRoot: string): string | null {
  const result = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "--verify", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString().trim() || null : null;
}

function gameGraphInputs(globals: GlobalArgs) {
  if (!globals.game) return {};
  const root = gameSharedToolDataRoot(globals.game.gameId);
  return {
    knowledgeRoot: resolve(globals.game.gameDir, "knowledge"),
    reportPath: globals.game.validation.reportPath,
    ghidraIndexesRoot: resolve(root, 'ghidra/indexes'),
    opseqIndexesRoot: resolve(root, 'opseq/indexes'),
  };
}
