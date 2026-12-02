import { TraceLevel, type EventData } from "@codecaine-ai/agent-kernel-protocol";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  createBashToolDefinition,
  type BashOperations,
} from "@codecaine-ai/agent-kernel/pi-sdk";
import type { AgentContextResolver } from "@codecaine-ai/agent-kernel/context";
import type { ParsedAgent } from "@codecaine-ai/agent-kernel/spawn-pipeline";
import type { PiRunResult, RuntimeAgentRole } from "@server/core/shared/types";
import type { PiRunOptions } from "@server/infrastructure/agent-runtime/runtime";
import { buildAgentTools, type AgentToolRuntimeContext } from "@server/core/tools";
import {
  meleeKernelAgent,
  toKernelParsedAgentFromBundle,
  type KernelAgentId,
} from "@server/core/agent-catalog/kernel-catalog";

import {
  createMeleeKernel,
  type MeleeKernelSpawnAdapter,
  type MeleeKernelSpawnContext,
  type MeleeKernelSpawnOptions,
} from "@server/infrastructure/kernel/bridge/kernel";
import {
  createMeleeKernelSpawnAgent,
  type BuildMeleeKernelToolFactories,
  type KernelSpawnAgentFactoryPort,
} from "@server/infrastructure/kernel/bridge/spawn-agent";
import { createMeleeKernelBridgeConfig } from "@server/infrastructure/kernel/bridge/config";
import { meleeKernelRuntimeRequiredFromEnvEffect } from "@server/infrastructure/kernel/bridge/database";
import {
  getDefaultMeleeKernelRuntime,
  type MeleeKernelRuntime,
} from "@server/infrastructure/kernel/bridge/runtime";
import type { MeleeTraceWriter } from "@server/infrastructure/kernel/bridge/trace-writer";
import { runPiAgent } from "./runtime/pi-agent.js";
import { Config, Data, Effect, Option, Schema } from "effect"
import { fromPromise, fromSync, Rejected, runPromise, runSync } from "@server/core/shared/run";

/** A Melee agent spawn was asked for something the runner cannot do. */
export class MeleeKernelPiRunnerError extends Data.TaggedError("MeleeKernelPiRunnerError")<{
  readonly message: string;
}> {}

/** One optional environment variable, read through Config. */
const optionalEnv = (name: string) => Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));

export const MELEE_AGENT_SPAWN_STARTED_EVENT = "melee:agent_spawn_started";
export const MELEE_AGENT_SPAWN_COMPLETED_EVENT = "melee:agent_spawn_completed";
export const MELEE_AGENT_SPAWN_FAILED_EVENT = "melee:agent_spawn_failed";

const CHILD_REAPER_GRACE_MS = 5_000;

const ChildReaperSignal = Schema.Literals(["SIGTERM", "SIGKILL"])
type ChildReaperSignal = typeof ChildReaperSignal.Type
type ChildReaperKill = (pid: number, signal: ChildReaperSignal) => unknown;

export interface PiChildProcessReaper {
  registerProcessGroup(pgid: number): void;
  unregisterProcessGroup(pgid: number): void;
  processGroupCount(): number;
  handleSignal(signal: "SIGTERM" | "SIGINT"): void;
}

export function createPiChildProcessReaper(opts: {
  kill?: ChildReaperKill;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  exit?: (code: number) => void;
  platform?: NodeJS.Platform;
  graceMs?: number;
} = {}): PiChildProcessReaper {
  const processGroups = new Set<number>();
  const kill = opts.kill ?? process.kill;
  const schedule = opts.schedule ?? setTimeout;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const platform = opts.platform ?? process.platform;
  const graceMs = opts.graceMs ?? CHILD_REAPER_GRACE_MS;
  let reaping = false;

  const signalAll = (signal: ChildReaperSignal): void => {
    for (const pgid of [...processGroups]) {
      try {
        kill(platform === "win32" ? pgid : -pgid, signal);
      } catch (error) {
        const code = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
        if (code === "ESRCH") processGroups.delete(pgid);
      }
    }
  };

  return {
    registerProcessGroup(pgid) {
      if (Number.isSafeInteger(pgid) && pgid > 0) processGroups.add(pgid);
    },
    unregisterProcessGroup(pgid) {
      if (!reaping) processGroups.delete(pgid);
    },
    processGroupCount() {
      return processGroups.size;
    },
    handleSignal(signal) {
      const exitCode = signal === "SIGINT" ? 130 : 143;
      if (reaping) {
        signalAll("SIGKILL");
        processGroups.clear();
        exit(exitCode);
        return;
      }
      reaping = true;
      signalAll("SIGTERM");
      schedule(() => {
        signalAll("SIGKILL");
        processGroups.clear();
        exit(exitCode);
      }, graceMs);
    },
  };
}

function childReaperDisabled(): boolean {
  return runSync(optionalEnv("ORCH_NO_CHILD_REAPER").pipe(Config.map((value) => value === "1")));
}

const livePiChildProcessReaper = createPiChildProcessReaper();
let childReaperHandlersInstalled = false;

function installChildReaperSignalHandlers(): void {
  if (childReaperHandlersInstalled || childReaperDisabled()) return;
  childReaperHandlersInstalled = true;
  const install = (signal: "SIGTERM" | "SIGINT"): void => {
    const handler = (): void => {
      if (livePiChildProcessReaper.processGroupCount() > 0) {
        livePiChildProcessReaper.handleSignal(signal);
        return;
      }
      process.off(signal, handler);
      process.kill(process.pid, signal);
    };
    process.on(signal, handler);
  };
  install("SIGTERM");
  install("SIGINT");
}

function shellPath(): string {
  if (process.platform === "win32") return "bash.exe";
  return existsSync("/bin/bash") ? "/bin/bash" : "bash";
}

function signalProcessGroup(pgid: number, signal: ChildReaperSignal): void {
  try {
    process.kill(process.platform === "win32" ? pgid : -pgid, signal);
  } catch {
    // The process may have completed between the caller's check and the signal.
  }
}

function trackedBashOperations(): BashOperations {
  return {
    exec(command, cwd, options) {
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        installChildReaperSignalHandlers();
        const child = spawn(shellPath(), ["-c", command], {
          cwd,
          // Node's POSIX spawn API creates a new process group only when detached is true.
          // The child remains tracked and is never unref'ed, so normal completion is unchanged.
          detached: process.platform !== "win32",
          // With no env, spawn passes the process environment on.
          ...(options.env ? { env: options.env } : {}),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        const pgid = child.pid;
        if (pgid) livePiChildProcessReaper.registerProcessGroup(pgid);
        let timedOut = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let settled = false;

        const cleanup = (): void => {
          if (pgid) livePiChildProcessReaper.unregisterProcessGroup(pgid);
          if (timeout) clearTimeout(timeout);
          options.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          if (pgid) signalProcessGroup(pgid, "SIGKILL");
        };
        child.stdout?.on("data", options.onData);
        child.stderr?.on("data", options.onData);
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });
        child.once("close", (exitCode) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (options.signal?.aborted) reject(new Error("aborted"));
          else if (timedOut) reject(new Error(`timeout:${options.timeout}`));
          else resolve({ exitCode });
        });
        if (options.timeout !== undefined && options.timeout > 0) {
          timeout = setTimeout(() => {
            timedOut = true;
            if (pgid) signalProcessGroup(pgid, "SIGKILL");
          }, options.timeout * 1_000);
        }
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export const MeleeKernelSpawnStrategy = Schema.Literals(["auto", "kernel"])
export type MeleeKernelSpawnStrategy = typeof MeleeKernelSpawnStrategy.Type

export const MeleeKernelAgentCatalogEntry = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  model: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  tools: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  disallowedTools: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  thinking: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
export type MeleeKernelAgentCatalogEntry = typeof MeleeKernelAgentCatalogEntry.Type

export interface KernelPromptBundleConversion {
  parsed: ParsedAgent;
  userPrompt: string;
  contextResolver?: AgentContextResolver | null;
}

export type ResolveMeleeKernelAgent = (
  role: RuntimeAgentRole,
  catalogAgentId?: KernelAgentId,
) => MeleeKernelAgentCatalogEntry;

export type ConvertMeleeKernelPromptBundle = (
  entry: MeleeKernelAgentCatalogEntry,
  bundle: PiRunOptions["prompt"],
) => KernelPromptBundleConversion;

export type MeleeKernelSpawnTraceWriter =
  Pick<MeleeTraceWriter, "submitAppEvent"> &
  Partial<Pick<MeleeTraceWriter, "submit">>;
export interface MeleeKernelSpawnRuntime {
  config?: Pick<MeleeKernelRuntime["config"], "markerConfig" | "piSessionsDir">;
  db?: unknown;
  traceWriter?: MeleeKernelSpawnTraceWriter;
  upsertSpawnContainers?: MeleeKernelRuntime["upsertSpawnContainers"];
}

export interface MeleeKernelPiRunOptions extends PiRunOptions {
  catalogAgentId?: KernelAgentId;
  autoInitializeKernelRuntime?: boolean;
  kernelContext?: MeleeKernelSpawnContext;
  kernelOptions?: MeleeKernelSpawnOptions;
  kernelRuntime?: MeleeKernelSpawnRuntime | null;
  kernelSpawnStrategy?: MeleeKernelSpawnStrategy;
  traceWriter?: MeleeKernelSpawnTraceWriter;
}

export type PiRunAgentPort = (options: PiRunOptions) => Promise<PiRunResult>;

export interface CreateMeleeKernelPiAgentRunnerOptions {
  buildToolFactories?: BuildMeleeKernelToolFactories;
  createKernelSpawnAgent?: KernelSpawnAgentFactoryPort;
  resolveKernelAgent?: ResolveMeleeKernelAgent;
  runPiAgent?: PiRunAgentPort;
  toKernelParsedAgentFromBundle?: ConvertMeleeKernelPromptBundle;
}

function defaultKernelAgent(role: RuntimeAgentRole): MeleeKernelAgentCatalogEntry {
  return {
    name: role,
    tools: [],
    disallowedTools: [],
    thinking: null,
  };
}

function defaultParsedAgentFromBundle(
  entry: MeleeKernelAgentCatalogEntry,
  bundle: PiRunOptions["prompt"],
): KernelPromptBundleConversion {
  return {
    parsed: {
      config: {
        name: entry.name,
        description: "",
        model: entry.model ?? "unspecified",
        tools: entry.tools ?? [],
        disallowedTools: entry.disallowedTools ?? [],
        variables: {},
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
      },
      body: bundle.systemPrompt,
    },
    userPrompt: bundle.userPrompt,
    contextResolver: null,
  };
}

function defaultKernelContext(options: PiRunOptions): MeleeKernelSpawnContext {
  return {
    workingDir: options.cwd,
    phase: options.role,
    metadata: {
      role: options.role,
      outputDir: options.outputDir,
      dryRun: options.dryRun,
    },
  };
}

function kernelOptionsFor(options: PiRunOptions, overrides?: MeleeKernelSpawnOptions): MeleeKernelSpawnOptions {
  const provider = options.provider ?? undefined;
  const model = options.model ?? undefined;
  const spawnModel = provider && model ? `${provider}/${model}` : model;
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(spawnModel === undefined ? {} : { model: spawnModel }),
    ...overrides,
    metadata: {
      role: options.role,
      outputDir: options.outputDir,
      dryRun: options.dryRun,
      ...(overrides?.metadata ?? {}),
    },
  };
}

const spawnStrategyFromEnv = Effect.gen(function* () {
  const value = yield* optionalEnv("ORCH_AGENT_KERNEL_SPAWN_STRATEGY");
  if (!value) return "auto" as const;
  if (value === "kernel" || value === "auto") return value;
  return yield* new MeleeKernelPiRunnerError({
    message: `Unsupported ORCH_AGENT_KERNEL_SPAWN_STRATEGY "${value}"; expected "auto" or "kernel"`,
  });
});

function spawnEventData(
  options: PiRunOptions,
  extra: Record<string, unknown> = {},
): EventData {
  return {
    agent: options.role,
    outputDir: options.outputDir,
    dryRun: options.dryRun,
    systemTemplatePath: options.prompt.systemTemplatePath,
    userTemplatePath: options.prompt.userTemplatePath,
    ...extra,
  } as EventData;
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function kernelSessionBindingEntries(
  context: MeleeKernelSpawnContext,
  options: PiRunOptions,
  markerConfig: MeleeKernelRuntime["config"]["markerConfig"],
): PiRunOptions["customSessionEntries"] {
  if (!context.appSessionId) return undefined;
  const metadata = context.metadata ?? {};
  const lineage = context.containerLineage ?? [];
  const leaf = lineage.length > 0 ? lineage[lineage.length - 1] : undefined;
  return [
    {
      customType: markerConfig.sessionBinding,
      data: {
        appSessionId: context.appSessionId,
        appSessionSlug:
          metadataString(metadata, "appSessionSlug") ??
          metadataString(metadata, "sessionId") ??
          metadataString(metadata, "runId") ??
          context.appSessionId,
        appSessionDir:
          metadataString(metadata, "appSessionDir") ??
          metadataString(metadata, "stateDir") ??
          context.workingDir ??
          options.cwd,
        containerId: context.containerId,
        phase: context.phase ?? options.role,
        agentName: options.role,
        role: options.role,
        displayLabel: leaf?.label ?? options.role,
        workingDir: context.workingDir ?? options.cwd,
        outputDir: options.outputDir,
        metadata,
      },
    },
  ];
}

function submitSpawnEvent(
  traceWriter: MeleeKernelSpawnTraceWriter | undefined,
  context: MeleeKernelSpawnContext,
  type: string,
  options: PiRunOptions,
  eventData: Record<string, unknown> = {},
): Effect.Effect<void, Rejected> {
  const appSessionId = context.appSessionId;
  if (!traceWriter || !appSessionId) return Effect.void;
  return fromPromise(() =>
    traceWriter.submitAppEvent({
      appSessionId,
      ...(context.containerId ? { containerId: context.containerId } : {}),
      type,
      traceLevel: TraceLevel.PROCESSING,
      agentId: options.role,
      eventData: spawnEventData(options, eventData),
    }),
  ).pipe(Effect.asVoid);
}

let runtimeStepWarningShown = false;

/** A kernel observability step. It fails the spawn only when the runtime is required. */
function runRuntimeStep<E>(
  label: string,
  required: boolean,
  step: Effect.Effect<void, E>,
): Effect.Effect<void, E> {
  return step.pipe(
    Effect.catch((error) => {
      if (required) return Effect.fail(error);
      if (runtimeStepWarningShown) return Effect.void;
      runtimeStepWarningShown = true;
      const cause = error instanceof Rejected ? error.cause : error;
      return Effect.logWarning(
        `Agent Kernel runtime step "${label}" failed; continuing without persisted kernel observability for this spawn: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }),
  );
}

function directUserPromptForContextSpawn(
  piOptions: PiRunOptions,
  prompt: string,
): string {
  const renderedContext = piOptions.prompt.kernelContext?.renderedContext?.trim();
  if (!renderedContext) return prompt;
  const turnPrompt = prompt.trim();
  if (!turnPrompt || turnPrompt === renderedContext) return renderedContext;
  return `${renderedContext}\n\n${turnPrompt}`;
}

/**
 * The spawn adapter for a dry run or a spawn with no kernel createSpawnAgent:
 * it runs the agent through the runPiAgent port. createMeleeKernel awaits it.
 */
function piAgentSpawnAdapter(input: {
  entry: MeleeKernelAgentCatalogEntry;
  converted: KernelPromptBundleConversion;
  context: MeleeKernelSpawnContext;
  piOptions: PiRunOptions;
  markerConfig: MeleeKernelRuntime["config"]["markerConfig"];
  runPiAgent: PiRunAgentPort | undefined;
}): MeleeKernelSpawnAdapter<PiRunResult> {
  const { entry, converted, context, piOptions, markerConfig, runPiAgent } = input;
  return (name, prompt) =>
    runPromise(
      Effect.gen(function* () {
        if (!runPiAgent) {
          return yield* new MeleeKernelPiRunnerError({
            message: "createMeleeKernelPiAgentRunner requires a runPiAgent port",
          });
        }
        if (name !== entry.name) {
          return yield* new MeleeKernelPiRunnerError({
            message: `Melee kernel spawn mismatch: expected ${entry.name}, got ${name}`,
          });
        }
        const userPrompt = converted.contextResolver
          ? directUserPromptForContextSpawn(piOptions, prompt)
          : prompt;
        const piLifecycleCustomType =
          piOptions.piLifecycleCustomType ?? (context.appSessionId ? markerConfig.lifecycle : undefined);
        return yield* fromPromise(() =>
          runPiAgent({
            ...piOptions,
            customSessionEntries: [
              ...(piOptions.customSessionEntries ?? []),
              ...(kernelSessionBindingEntries(context, piOptions, markerConfig) ?? []),
            ],
            ...(piLifecycleCustomType === undefined ? {} : { piLifecycleCustomType }),
            prompt: {
              ...piOptions.prompt,
              systemPrompt: converted.parsed.body,
              userPrompt,
            },
          }),
        );
      }),
    );
}

export function createMeleeKernelPiAgentRunner(
  deps: CreateMeleeKernelPiAgentRunnerOptions = {},
): (options: MeleeKernelPiRunOptions) => Promise<PiRunResult> {
  const resolveKernelAgent = deps.resolveKernelAgent ?? defaultKernelAgent;
  const convertPromptBundle = deps.toKernelParsedAgentFromBundle ?? defaultParsedAgentFromBundle;
  const runnerError = (message: string) => new MeleeKernelPiRunnerError({ message });

  const runMeleeKernelPiAgent = Effect.fn("runMeleeKernelPiAgent")(function* (options: MeleeKernelPiRunOptions) {
    const {
      autoInitializeKernelRuntime = true,
      kernelContext,
      kernelOptions,
      kernelRuntime,
      kernelSpawnStrategy,
      traceWriter,
      ...piOptions
    } = options;
    const entry = yield* fromSync(() => resolveKernelAgent(piOptions.role, piOptions.catalogAgentId));
    const converted = yield* fromSync(() => convertPromptBundle(entry, piOptions.prompt));
    const context = {
      ...defaultKernelContext(piOptions),
      ...(kernelContext ?? {}),
      metadata: {
        ...defaultKernelContext(piOptions).metadata,
        ...(kernelContext?.metadata ?? {}),
        kernelAgentId: entry.name,
      },
    };
    const stateDir = metadataString(context.metadata, "stateDir");
    const runtime: MeleeKernelSpawnRuntime | null =
      kernelRuntime ??
      (autoInitializeKernelRuntime
        ? yield* fromPromise(() =>
            getDefaultMeleeKernelRuntime({
              config: {
                workingDir: piOptions.cwd,
              },
              database: stateDir ? { stateDir } : {},
            }),
          )
        : null);
    const spawnTraceWriter = traceWriter ?? runtime?.traceWriter;
    const runtimeRequired = kernelRuntime != null || (yield* meleeKernelRuntimeRequiredFromEnvEffect);
    const markerConfig =
      runtime?.config?.markerConfig ??
      createMeleeKernelBridgeConfig({ workingDir: piOptions.cwd }).markerConfig;
    const strategy = kernelSpawnStrategy ?? (yield* spawnStrategyFromEnv);
    const useKernelCreateSpawnAgent =
      strategy === "kernel" ||
      (strategy === "auto" && Boolean(runtime?.db && context.appSessionId && !piOptions.dryRun));
    const kernelUserPrompt = converted.userPrompt;

    if (strategy === "kernel" && piOptions.dryRun) {
      return yield* runnerError("Kernel createSpawnAgent strategy does not support Pi dryRun");
    }
    if (!piOptions.dryRun && !useKernelCreateSpawnAgent) {
      const reason = !runtime?.db
        ? "initialized kernel runtime DB"
        : !context.appSessionId
          ? "kernel app session id"
          : "kernel spawn strategy";
      return yield* runnerError(`Non-dry Melee agent spawns must use kernel createSpawnAgent; missing ${reason}.`);
    }

    let spawnAgent: MeleeKernelSpawnAdapter<PiRunResult>;
    if (useKernelCreateSpawnAgent) {
      const db = runtime?.db;
      if (!db) {
        return yield* runnerError("Kernel createSpawnAgent strategy requires an initialized kernel runtime DB");
      }
      const piSessionsDir = runtime?.config?.piSessionsDir;
      if (!piSessionsDir) {
        return yield* runnerError("Kernel createSpawnAgent strategy requires runtime.config.piSessionsDir");
      }
      spawnAgent = createMeleeKernelSpawnAgent({
        piOptions,
        expectedAgentName: entry.name,
        parsedAgent: converted.parsed,
        contextResolver: converted.contextResolver ?? null,
        runtime: {
          db,
          config: { markerConfig, piSessionsDir },
          ...(spawnTraceWriter ? { traceWriter: spawnTraceWriter } : {}),
        },
        ...(deps.buildToolFactories ? { buildToolFactories: deps.buildToolFactories } : {}),
        ...(deps.createKernelSpawnAgent ? { createSpawnAgent: deps.createKernelSpawnAgent } : {}),
      });
    } else {
      spawnAgent = piAgentSpawnAdapter({
        entry,
        converted,
        context,
        piOptions,
        markerConfig,
        runPiAgent: deps.runPiAgent,
      });
    }
    const kernel = yield* Effect.acquireRelease(
      Effect.sync(() => createMeleeKernel<PiRunResult>({ spawnAgent })),
      (created) => Effect.sync(() => created.dispose()),
    );

    const upsertSpawnContainers = runtime?.upsertSpawnContainers;
    if (upsertSpawnContainers) {
      yield* runRuntimeStep(
        "upsert spawn containers",
        runtimeRequired,
        fromPromise(() => upsertSpawnContainers(context)),
      );
    }
    yield* runRuntimeStep(
      "submit spawn started event",
      runtimeRequired,
      submitSpawnEvent(spawnTraceWriter, context, MELEE_AGENT_SPAWN_STARTED_EVENT, piOptions),
    );
    return yield* fromPromise(() =>
      kernel.spawnAgent(entry.name, kernelUserPrompt, context, kernelOptionsFor(piOptions, kernelOptions)),
    ).pipe(
      Effect.matchEffect({
        onSuccess: (result) => {
          const status = result.failed || result.providerError ? "failed" : result.dryRun ? "dry_run" : "succeeded";
          const eventType =
            result.failed || result.providerError
              ? MELEE_AGENT_SPAWN_FAILED_EVENT
              : MELEE_AGENT_SPAWN_COMPLETED_EVENT;
          return runRuntimeStep(
            "submit spawn completed event",
            runtimeRequired,
            submitSpawnEvent(spawnTraceWriter, context, eventType, piOptions, {
              sessionId: result.sessionId,
              sessionFile: result.sessionFile ?? null,
              outputPath: result.outputPath,
              status,
              error: result.error ?? result.providerError ?? null,
            }),
          ).pipe(Effect.as(result));
        },
        onFailure: (rejected) =>
          runRuntimeStep(
            "submit spawn failed event",
            runtimeRequired,
            submitSpawnEvent(spawnTraceWriter, context, MELEE_AGENT_SPAWN_FAILED_EVENT, piOptions, {
              status: "failed",
              error: rejected.cause instanceof Error ? rejected.cause.message : String(rejected.cause),
            }),
          ).pipe(Effect.andThen(Effect.fail(rejected))),
      }),
    );
  });

  // Callers await the runner's Promise.
  return (options) => runPromise(Effect.scoped(runMeleeKernelPiAgent(options)));
}

export const buildMeleeKernelToolFactories: BuildMeleeKernelToolFactories = (options) => {
  const toolContext: AgentToolRuntimeContext = {
    role: options.role,
    cwd: options.cwd,
    repoRoot: options.cwd,
    ...(options.toolContext ?? {}),
  };
  const toolFactories: ReturnType<BuildMeleeKernelToolFactories> = [
    ...buildAgentTools(toolContext, options.toolProfile),
    ...(options.customTools ?? []),
  ].map((tool) => {
    return (pi) => {
      pi.registerTool(tool as never);
    };
  });
  if (options.bashOperations || !childReaperDisabled()) {
    toolFactories.push((pi) => {
      pi.registerTool(createBashToolDefinition(toolContext.cwd, {
        operations: options.bashOperations ?? trackedBashOperations(),
        ...(options.bashEnvironment
          ? {
              exposeSessionEnvironment: false,
              spawnHook: (context) => ({ ...context, env: { ...options.bashEnvironment } }),
            }
          : {}),
      }) as never);
    });
  }
  return toolFactories;
};

export const runMeleeKernelPiAgent = createMeleeKernelPiAgentRunner({
  buildToolFactories: buildMeleeKernelToolFactories,
  resolveKernelAgent(role, catalogAgentId) {
    return meleeKernelAgent(catalogAgentId ?? (role as KernelAgentId));
  },
  runPiAgent,
  toKernelParsedAgentFromBundle(entry, bundle) {
    return toKernelParsedAgentFromBundle(meleeKernelAgent(entry.name as KernelAgentId), bundle);
  },
});
