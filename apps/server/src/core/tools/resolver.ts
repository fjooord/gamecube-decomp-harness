import { existsSync, readFileSync } from "node:fs";
import { gameLayoutPath, readGameConfigWithLocal } from "@server/core/game-registry/config.js";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  defaultToolpackId,
  defaultToolpackIdEffect,
  packageRoot,
  gameRoot,
  toolpackRoot,
  toolpackRootEffect,
} from "@server/core/knowledge/paths";
import type { RunGameMetadata } from "@server/core/shared/types";
import type { SandboxHandle } from "@server/core/job-queue/sandbox.js";
import { runCommand } from "@server/infrastructure/shell";
import { resolveStateToolArtifact, resolveToolPlatformEffect, type ToolPlatform, type ToolPlatformError } from "./platform.js";
import { sandboxM2cArgs, sandboxM2cArgsError, sandboxM2cReady } from "./wrappers/m2c-decompile.js";
import { runSandboxTypeLayoutLookupEffect } from "./wrappers/type-layout-fetch.js";
import { ASM_WINDOW_SEARCH_TOOL_ID, runSandboxAsmWindowSearchEffect } from "./wrappers/asm-window-search.js";
import {
  runSandboxMwccAllocAnalyzeEffect,
  runSandboxMwccAllocCompareEffect,
  runSandboxMwccAllocCompareSourcesEffect,
  runSandboxMwccAllocSnapshotEffect,
} from "./wrappers/mwcc-alloc.js";
import { commandPayload, realCodeEvidenceSandboxArgsEffect, runWorkspaceToolApiEffect, sandboxPrerequisiteMissing } from "./wrappers/workspace-tool-exec.js";
import { toolTimeoutScaleEffect } from "./timeout-scale.js";
import { gameStackFramePolicy, STACK_FRAME_POLICY_ENV } from "./stack-frame-policy.js";
import { gameSteeringGate, STEERING_GATE_ENV, steeringGateActive } from "./steering-gate.js";
import { gameOrdering, orderingToolEnv } from "./ordering.js";
import { Config, Data, Effect, Option, Schema } from "effect"
import { fromPromise, type Rejected, runPromise, runSync } from "@server/core/shared/run"

export { SANDBOX_TOOLPACK_ROOT } from "./wrappers/workspace-tool-exec.js";

const WORKSPACE_SURFACED_SCRIPTS: Record<string, "*" | readonly string[]> = {
  checkdiff: "*",
  objdiff_score: "*",
  source_permuter: "*",
  type_oracle: "*",
  mwcc_debug: ["dump_function.py", "diagnose.py"],
  review_lint: ["sdata2_order_helper.py"],
  // unused_stub_test: MWCC compiles of the claim's checkout; sandbox only (see runRegisteredToolApi).
  steering_check: ["unused_test.py"],
};

/** Env var naming the host game checkout for host-executed tools (never a sandbox path). */
export const GAME_HOST_REPO_ROOT_ENV = "ORCH_GAME_HOST_REPO_ROOT";

export interface ToolRuntimeContext {
  game?: RunGameMetadata;
  repoRoot?: string;
  /**
   * Host checkout of the game repo. Worker contexts point `repoRoot` and
   * `game.repoRoot` at the sandbox workspace; host-executed tools that read
   * the map, symbols or headers use this instead.
   */
  hostRepoRoot?: string;
  stateDir?: string;
  toolPlatform?: ToolPlatform;
  worktreeId?: string;
  claimId?: string;
  packet?: Record<string, unknown>;
  sandboxHandle?: SandboxHandle;
  /** Active sandbox profile's CPU-sensitive tool timeout multiplier (default 1). */
  timeoutScale?: number;
}

export interface RegisteredToolApiDependencies {
  runCommand?: typeof runCommand;
}

export const GameToolConfig = Schema.Struct({
  toolpacks: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  bindingsRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  toolsRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  reportPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  sharedDataRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  worktreeCacheRoot: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type GameToolConfig = typeof GameToolConfig.Type

export const GameToolBinding = Schema.Struct({
  tool: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  enabled: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  implementation: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  sharedDataRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  worktreeCacheRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  overrideToolRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  overrideApiRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))))
})
export type GameToolBinding = typeof GameToolBinding.Type

export interface ToolpackToolEntry {
  id: string;
  path?: string;
  category?: string;
  process_role?: string;
  active?: boolean;
  [key: string]: unknown;
}

export interface ResolvedRegisteredTool {
  toolId: string;
  toolpackId: string;
  toolpackRoot: string;
  packToolRoot: string;
  toolRoot: string;
  apiRoot: string;
  gameId: string;
  gameDir: string;
  gameRepoRoot: string;
  /** Host checkout for host-executed tools (`ORCH_GAME_HOST_REPO_ROOT`). */
  gameHostRepoRoot: string;
  gameStateDir: string;
  worktreeId: string;
  bindingPath: string;
  binding: GameToolBinding;
  enabled: boolean;
  sharedDataRoot: string;
  worktreeCacheRoot: string;
  env: Record<string, string>;
  registryEntry: ToolpackToolEntry;
}

interface ToolRegistryFile {
  tools?: Array<string | ToolpackToolEntry>;
}

interface ToolpackFile {
  tools?: Array<string | ToolpackToolEntry>;
}

const GameRuntimePaths = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  gameDir: Schema.mutableKey(Schema.String),
  repoRoot: Schema.mutableKey(Schema.String),
  hostRepoRoot: Schema.mutableKey(Schema.String),
  stateDir: Schema.mutableKey(Schema.String),
  descriptorPath: Schema.mutableKey(Schema.String)
})
type GameRuntimePaths = typeof GameRuntimePaths.Type

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJsonObject(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return isRecord(parsed) ? parsed : null;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringArrayField(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.map((item) => stringField(item)).filter((item): item is string => Boolean(item));
  return strings.length ? strings : undefined;
}

function stringMapField(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value)
    .map(([key, item]) => [key, stringField(item)] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function gameRuntimePaths(context: ToolRuntimeContext): GameRuntimePaths {
  const gameId = context.game?.gameId ?? "melee";
  const descriptorPath = context.game?.descriptorPath ?? resolve(gameRoot(gameId), "game.json");
  const gameDir = dirname(descriptorPath);
  const raw = existsSync(descriptorPath) ? readGameConfigWithLocal(descriptorPath) : {};
  const configuredRepoRoot = (stringField(raw.repoRoot) ? resolve(gameDir, raw.repoRoot as string) : undefined) ?? gameLayoutPath(gameDir, "workspace/checkout");
  const repoRoot = context.repoRoot ?? context.game?.repoRoot ?? configuredRepoRoot;
  return {
    gameId,
    gameDir,
    descriptorPath,
    repoRoot,
    // A sandbox-attached context's repoRoot is a sandbox path; never hand it to host tools.
    hostRepoRoot: context.hostRepoRoot ?? (context.sandboxHandle ? configuredRepoRoot : repoRoot),
    stateDir: context.stateDir ?? context.game?.stateDir ?? (stringField(raw.stateDir) ? resolve(gameDir, raw.stateDir as string) : undefined) ?? gameLayoutPath(gameDir, "runtime/state"),
  };
}

/** `{ [key]: value }`, or no key at all when the value is undefined (an optional key is never set to undefined). */
function optionalEntry<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  const entry: { [P in K]?: V } = {};
  if (value !== undefined) entry[key] = value;
  return entry;
}

function gameToolsConfig(paths: GameRuntimePaths): GameToolConfig {
  const raw = existsSync(paths.descriptorPath) ? readGameConfigWithLocal(paths.descriptorPath) : null;
  const tools = isRecord(raw?.tools) ? raw.tools : {};
  return {
    ...optionalEntry("toolpacks", stringArrayField(tools.toolpacks)),
    ...optionalEntry("bindingsRoot", stringField(tools.bindingsRoot)),
    ...optionalEntry("toolsRoot", stringField(tools.toolsRoot)),
    ...optionalEntry("reportPath", isRecord(raw?.validation) ? stringField(raw.validation.reportPath) : undefined),
    ...optionalEntry("sharedDataRoot", stringField(tools.sharedDataRoot)),
    ...optionalEntry("worktreeCacheRoot", stringField(tools.worktreeCacheRoot)),
  };
}

function gameWiboPath(paths: GameRuntimePaths, toolsRoot: string | undefined, toolPlatform: ToolPlatform): string | null {
  return resolveStateToolArtifact({ stateDir: paths.stateDir, gameDir: paths.gameDir, toolsRoot, name: "wibo", platform: toolPlatform });
}

function normalizeToolEntry(entry: string | ToolpackToolEntry): ToolpackToolEntry {
  if (typeof entry === "string") return { id: entry, path: entry };
  return { ...entry, path: entry.path ?? entry.id };
}

export function toolpackIdForContext(context: ToolRuntimeContext = {}): string {
  const paths = gameRuntimePaths(context);
  return gameToolsConfig(paths).toolpacks?.[0] ?? defaultToolpackId();
}

export function readToolpackToolEntries(toolpackId = defaultToolpackId()): ToolpackToolEntry[] {
  const root = toolpackRoot(toolpackId);
  const registryPath = resolve(root, "registry.json");
  const registry = readJsonObject(registryPath) as ToolRegistryFile | null;
  if (registry?.tools?.length) {
    return registry.tools.map(normalizeToolEntry).filter((entry) => entry.active !== false);
  }

  const toolpackPath = resolve(root, "toolpack.json");
  const toolpack = readJsonObject(toolpackPath) as ToolpackFile | null;
  return (toolpack?.tools ?? []).map(normalizeToolEntry).filter((entry) => entry.active !== false);
}

export function registeredToolIdsForContext(context: ToolRuntimeContext = {}): Set<string> {
  return new Set(readToolpackToolEntries(toolpackIdForContext(context)).map((entry) => entry.id));
}

function resolveGamePath(baseDir: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(baseDir, value);
}

function replaceTokens(value: string, tokens: Record<string, string>): string {
  let next = value;
  for (const [key, tokenValue] of Object.entries(tokens)) {
    next = next.replaceAll(`{${key}}`, tokenValue).replaceAll(`{{${key}}}`, tokenValue);
  }
  return next;
}

function specificGamePath(baseDir: string, value: string, tokens: Record<string, string>): string {
  return resolveGamePath(baseDir, replaceTokens(value, tokens));
}

function scopedToolRoot(baseDir: string, value: string, toolId: string, tokens: Record<string, string>): string {
  const rendered = replaceTokens(value, tokens);
  const rooted = resolveGamePath(baseDir, rendered);
  return rendered.includes("{tool_id}") || rendered.includes("{{tool_id}}") || rooted.endsWith(`/${toolId}`)
    ? rooted
    : resolve(rooted, toolId);
}

function bindingForTool(gameDir: string, config: GameToolConfig, toolId: string): { path: string; binding: GameToolBinding } {
  const root = resolveGamePath(gameDir, config.bindingsRoot ?? gameLayoutPath(gameDir, "config/tools"));
  const path = resolve(root, `${toolId}.json`);
  const raw = readJsonObject(path);
  if (!raw) return { path, binding: { tool: toolId, enabled: true, implementation: "default" } };
  return {
    path,
    binding: {
      tool: stringField(raw.tool) ?? toolId,
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      implementation: stringField(raw.implementation) ?? "default",
      ...optionalEntry("sharedDataRoot", stringField(raw.sharedDataRoot)),
      ...optionalEntry("worktreeCacheRoot", stringField(raw.worktreeCacheRoot)),
      ...optionalEntry("overrideToolRoot", stringField(raw.overrideToolRoot)),
      ...optionalEntry("overrideApiRoot", stringField(raw.overrideApiRoot)),
      ...optionalEntry("env", stringMapField(raw.env)),
    },
  };
}

const runtimeWorktreeId = (context: ToolRuntimeContext): Effect.Effect<string, Config.ConfigError> => Effect.gen(function* () {
  const packetWorktree = stringField(context.packet?.worktree_id) ?? stringField(context.packet?.worktreeId);
  const fromEnv = Option.getOrUndefined(yield* Config.option(Config.String("ORCH_WORKTREE_ID")));
  return context.worktreeId ?? fromEnv ?? packetWorktree ?? context.claimId ?? "main";
});

function toolRuntimeMetadata(resolved: ResolvedRegisteredTool): Record<string, unknown> {
  return {
    toolpack_id: resolved.toolpackId,
    toolpack_root: resolved.toolpackRoot,
    tool_id: resolved.toolId,
    tool_root: resolved.toolRoot,
    api_root: resolved.apiRoot,
    game_id: resolved.gameId,
    game_dir: resolved.gameDir,
    game_repo_root: resolved.gameRepoRoot,
    game_state_dir: resolved.gameStateDir,
    worktree_id: resolved.worktreeId,
    shared_data_root: resolved.sharedDataRoot,
    worktree_cache_root: resolved.worktreeCacheRoot,
    binding_path: resolved.bindingPath,
    binding_enabled: resolved.enabled,
    registry_path: resolved.registryEntry.path ?? resolved.toolId,
  };
}

/** The tool id is not in the context's toolpack registry. */
export class UnknownToolIdError extends Data.TaggedError("UnknownToolIdError")<{ readonly message: string }> {}

type ResolveToolFailure = UnknownToolIdError | ToolPlatformError | Config.ConfigError;

/** Resolve a registered tool's roots, binding and env for a runtime context. */
export const resolveRegisteredToolEffect = (
  context: ToolRuntimeContext,
  toolId: string,
): Effect.Effect<ResolvedRegisteredTool, ResolveToolFailure> => Effect.gen(function* () {
  const paths = gameRuntimePaths(context);
  const config = gameToolsConfig(paths);
  const toolpackId = config.toolpacks?.[0] ?? (yield* defaultToolpackIdEffect);
  const packRoot = yield* toolpackRootEffect(toolpackId);
  const registryEntry = readToolpackToolEntries(toolpackId).find((entry) => entry.id === toolId);
  if (!registryEntry) {
    return yield* new UnknownToolIdError({ message: `Unknown tool id ${toolId} in toolpack ${toolpackId}` });
  }

  const { path: bindingPath, binding } = bindingForTool(paths.gameDir, config, toolId);
  const worktreeId = yield* runtimeWorktreeId(context);
  const tokens = {
    game_id: paths.gameId,
    tool_id: toolId,
    toolpack_id: toolpackId,
    worktree_id: worktreeId,
  };
  const packToolRoot = resolve(packRoot, registryEntry.path ?? toolId);
  const toolRoot = binding.overrideToolRoot ? specificGamePath(paths.gameDir, binding.overrideToolRoot, tokens) : packToolRoot;
  const apiRoot = binding.overrideApiRoot ? specificGamePath(paths.gameDir, binding.overrideApiRoot, tokens) : resolve(toolRoot, "api");
  const sharedDataRoot = binding.sharedDataRoot
    ? specificGamePath(paths.gameDir, binding.sharedDataRoot, tokens)
    : scopedToolRoot(paths.gameDir, config.sharedDataRoot ?? gameLayoutPath(paths.gameDir, "runtime/tool-data"), toolId, tokens);
  const worktreeCacheRoot = binding.worktreeCacheRoot
    ? specificGamePath(paths.gameDir, binding.worktreeCacheRoot, tokens)
    : scopedToolRoot(paths.gameDir, config.worktreeCacheRoot ?? gameLayoutPath(paths.gameDir, `runtime/tool-data/claims/${worktreeId}`), toolId, tokens);
  const env: Record<string, string> = {
    ORCH_TOOLPACK_ID: toolpackId,
    ORCH_TOOLPACK_ROOT: packRoot,
    ORCH_TOOL_ID: toolId,
    ORCH_TOOL_ROOT: toolRoot,
    ORCH_TOOL_API_ROOT: apiRoot,
    ORCH_TOOL_SHARED_DATA_ROOT: sharedDataRoot,
    ORCH_TOOL_WORKTREE_CACHE_ROOT: worktreeCacheRoot,
    ORCH_GAME_ID: paths.gameId,
    ORCH_GAME_DIR: paths.gameDir,
    ORCH_GAME_REPO_ROOT: paths.repoRoot,
    ORCH_GAME_STATE_DIR: paths.stateDir,
    [STACK_FRAME_POLICY_ENV]: gameStackFramePolicy({ gameId: paths.gameId, descriptorPath: paths.descriptorPath }),
    ORCH_WORKTREE_ID: worktreeId,
    ORCH_TOOL_BINDING_PATH: bindingPath,
    ORCH_TOOL_IMPL_ROOT: resolve(packRoot, "_impl/gamecube"),
  };
  // Steering-gated games only (SMS): games with the gate off (Melee) keep their tool env unchanged.
  const steeringGate = gameSteeringGate({ gameId: paths.gameId, descriptorPath: paths.descriptorPath });
  if (steeringGateActive(steeringGate)) {
    env[STEERING_GATE_ENV] = steeringGate;
    env[GAME_HOST_REPO_ROOT_ENV] = paths.hostRepoRoot;
  }
  // Ordering-active games only (SMS): games without an ordering block (Melee) keep their tool env unchanged.
  for (const [key, value] of Object.entries(orderingToolEnv(gameOrdering({ gameId: paths.gameId, descriptorPath: paths.descriptorPath })))) {
    env[key] = value;
  }
  const toolPlatform = yield* resolveToolPlatformEffect({ targetPlatform: context.toolPlatform ?? null });
  const wibo = gameWiboPath(paths, config.toolsRoot, toolPlatform);
  if (config.reportPath) env.ORCH_GAME_REPORT_PATH = config.reportPath;
  if (wibo) env.MWCC_WIBO = wibo;
  for (const [key, value] of Object.entries(binding.env ?? {})) {
    env[key] = replaceTokens(value, tokens);
  }

  return {
    toolId,
    toolpackId,
    toolpackRoot: packRoot,
    packToolRoot,
    toolRoot,
    apiRoot,
    gameId: paths.gameId,
    gameDir: paths.gameDir,
    gameRepoRoot: paths.repoRoot,
    gameHostRepoRoot: paths.hostRepoRoot,
    gameStateDir: paths.stateDir,
    worktreeId,
    bindingPath,
    binding,
    enabled: binding.enabled !== false,
    sharedDataRoot,
    worktreeCacheRoot,
    env,
    registryEntry,
  };
});

export function resolveRegisteredTool(context: ToolRuntimeContext, toolId: string): ResolvedRegisteredTool {
  return runSync(resolveRegisteredToolEffect(context, toolId));
}

/**
 * Run a registered tool's API script: in the claim's sandbox for the routed
 * tools, else on the host with the resolved tool env.
 */
export const runRegisteredToolApiEffect = (
  context: ToolRuntimeContext,
  toolId: string,
  scriptName: string,
  args: string[],
  dependencies: RegisteredToolApiDependencies = {},
): Effect.Effect<Record<string, unknown>, ResolveToolFailure | Rejected> => Effect.gen(function* () {
  const toolpackId = toolpackIdForContext(context);
  const availableToolIds = [...registeredToolIdsForContext(context)].sort();
  if (!availableToolIds.includes(toolId)) {
    return { status: "unknown_tool_id", tool_id: toolId, toolpack_id: toolpackId, available_tool_ids: availableToolIds };
  }

  const resolved = yield* resolveRegisteredToolEffect(context, toolId);
  const resolvedTool = toolRuntimeMetadata(resolved);
  if (!resolved.enabled) {
    return { status: "disabled_tool", tool_id: toolId, resolved_tool: resolvedTool };
  }

  const scriptPath = resolve(resolved.apiRoot, scriptName);
  const cwd = packageRoot();
  const commandRunner = dependencies.runCommand ?? runCommand;
  const timeoutScale = yield* toolTimeoutScaleEffect(context);
  // Worker tools run in the claim's sandbox (sandbox-first, plan 3.6) and never fall back to
  // the host: an image without a tool's prerequisite answers sandbox_prerequisite_missing.
  if (toolId === "real_code_evidence" && scriptName === "real_code_evidence.py" && context.sandboxHandle) {
    const routed = yield* realCodeEvidenceSandboxArgsEffect(context.sandboxHandle, args);
    if ("missing" in routed) return sandboxPrerequisiteMissing(toolId, routed.missing, resolvedTool);
    return yield* runWorkspaceToolApiEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      scriptName,
      args: routed.args,
      timeoutScale,
    });
  }
  if (toolId === "m2c_decomp" && scriptName === "decompile.py" && context.sandboxHandle) {
    const argsError = sandboxM2cArgsError(args);
    if (argsError) return { ...argsError, resolved_tool: resolvedTool };
    const sandboxHandle = context.sandboxHandle;
    if (!(yield* fromPromise(() => sandboxM2cReady(sandboxHandle)))) return sandboxPrerequisiteMissing(toolId, "pyelftools", resolvedTool);
    return yield* runWorkspaceToolApiEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      scriptName,
      args: sandboxM2cArgs(args, resolved.gameRepoRoot),
      timeoutScale,
    });
  }
  if (toolId === "mwcc_alloc" && (scriptName === "snapshot.py" || scriptName === "compare_sources.py") && !context.sandboxHandle) {
    return { status: "sandbox_required", guidance: "MWCC capture requires a worker sandbox.", resolved_tool: resolvedTool };
  }
  if (toolId === "steering_check" && !context.sandboxHandle) {
    return { status: "sandbox_required", guidance: "The UNUSED stub test compiles in the worker sandbox only.", resolved_tool: resolvedTool };
  }
  if (toolId === "mwcc_alloc" && context.sandboxHandle) {
    if (scriptName === "analyze.py") {
      const payload = yield* runSandboxMwccAllocAnalyzeEffect({ sandboxHandle: context.sandboxHandle, workspaceRoot: resolved.gameRepoRoot, args, timeoutScale });
      return { ...payload, resolved_tool: resolvedTool };
    }
    if (scriptName === "snapshot.py") {
      const payload = yield* runSandboxMwccAllocSnapshotEffect({
        sandboxHandle: context.sandboxHandle,
        workspaceRoot: resolved.gameRepoRoot,
        args,
        timeoutScale,
      });
      return { ...payload, resolved_tool: resolvedTool };
    }
    if (scriptName === "compare_sources.py") {
      const payload = yield* runSandboxMwccAllocCompareSourcesEffect({
        sandboxHandle: context.sandboxHandle,
        workspaceRoot: resolved.gameRepoRoot,
        args,
        timeoutScale,
      });
      return { ...payload, resolved_tool: resolvedTool };
    }
    if (scriptName === "compare.py") {
      const payload = yield* runSandboxMwccAllocCompareEffect({
        sandboxHandle: context.sandboxHandle,
        workspaceRoot: resolved.gameRepoRoot,
        args,
        timeoutScale,
      });
      return { ...payload, resolved_tool: resolvedTool };
    }
  }

  if (toolId === ASM_WINDOW_SEARCH_TOOL_ID && context.sandboxHandle) {
    return yield* runSandboxAsmWindowSearchEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      scriptName,
      args,
      timeoutScale,
    });
  }
  if (toolId === "review_lint" && scriptName === "scan.py" && context.sandboxHandle) {
    // Loaded on demand: the QA scan plan module imports this resolver.
    const { runSandboxReviewLintScanEffect } = yield* fromPromise(() => import("./wrappers/review-lint-scan.js"));
    return yield* runSandboxReviewLintScanEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      args,
      timeoutScale,
    });
  }
  if (toolId === "type_layout_lookup" && scriptName === "layout_lookup.py" && context.sandboxHandle) {
    const packetTarget = context.packet?.target;
    return yield* runSandboxTypeLayoutLookupEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      args,
      timeoutScale,
      targetSourcePath: packetTarget && typeof packetTarget === "object" && !Array.isArray(packetTarget)
        ? stringField((packetTarget as Record<string, unknown>).source_path) ?? null
        : null,
    });
  }

  const surfacedScripts = WORKSPACE_SURFACED_SCRIPTS[toolId];
  if (
    context.sandboxHandle
    && (surfacedScripts === "*" || surfacedScripts?.includes(scriptName))
  ) {
    return yield* runWorkspaceToolApiEffect({
      sandboxHandle: context.sandboxHandle,
      resolved,
      resolvedTool,
      scriptName,
      args,
      timeoutScale,
    });
  }

  if (!existsSync(scriptPath)) {
    return { status: "missing_api_script", tool_id: toolId, script_path: scriptPath, resolved_tool: resolvedTool };
  }

  const command = ["python3", scriptPath, ...args];
  const result = yield* fromPromise(() => commandRunner(cwd, command, { env: resolved.env }));
  return {
    ...commandPayload({ operation: `tool:${toolId}:${scriptName}`, command, cwd, ...result }),
    resolved_tool: resolvedTool,
  };
});

export function runRegisteredToolApi(
  context: ToolRuntimeContext,
  toolId: string,
  scriptName: string,
  args: string[],
  dependencies: RegisteredToolApiDependencies = {},
): Promise<Record<string, unknown>> {
  return runPromise(runRegisteredToolApiEffect(context, toolId, scriptName, args, dependencies));
}

export function resolvedToolRuntimeMetadata(context: ToolRuntimeContext, toolId: string): Record<string, unknown> {
  return toolRuntimeMetadata(resolveRegisteredTool(context, toolId));
}
