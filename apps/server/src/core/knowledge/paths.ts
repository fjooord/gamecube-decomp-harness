import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gameLayoutPath, readGameConfigWithLocal } from "../game-registry/config.js";
import { Config, Effect, Option, Schema } from "effect"
import { runSync } from "@server/core/shared/run"

const SourceRegistryEntry = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  path: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  active: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
type SourceRegistryEntry = typeof SourceRegistryEntry.Type

const SourceRegistryFile = Schema.Struct({
  sources: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Union([Schema.String, SourceRegistryEntry])))))
})
type SourceRegistryFile = typeof SourceRegistryFile.Type

/** A path override variable through Config; unset is undefined, and an empty value counts as unset by the callers. */
const envOverride = (name: string): Effect.Effect<string | undefined, Config.ConfigError> =>
  Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined));

/** An override path: absolute as given, relative to the package root otherwise. */
const overridePath = (override: string): string => (isAbsolute(override) ? override : resolve(packageRoot(), override));

export function packageRoot(): string {
  return fileURLToPath(new URL("../../../../..", import.meta.url));
}

export function knowledgeRoot(): string {
  return gameKnowledgeRoot();
}

/**
 * Platform-level knowledge shared by every game. Mirrors a game's
 * `knowledge/` layout (`sources/registry.json`, `sources/<section>/<id>`).
 * `ORCH_GLOBAL_KNOWLEDGE_ROOT` overrides it; default `<packageRoot>/knowledge/global`.
 */
const globalKnowledgeRootEffect: Effect.Effect<string, Config.ConfigError> = Effect.gen(function* () {
  const override = yield* envOverride("ORCH_GLOBAL_KNOWLEDGE_ROOT");
  return override ? overridePath(override) : resolve(packageRoot(), "knowledge/global");
});

export function globalKnowledgeRoot(): string {
  return runSync(globalKnowledgeRootEffect);
}

export function globalKnowledgeSourcesRoot(): string {
  return resolve(globalKnowledgeRoot(), "sources");
}

export function globalKnowledgeSourceRegistryPath(): string {
  return resolve(globalKnowledgeSourcesRoot(), "registry.json");
}

/** Storage root of a global (game-agnostic) source, resolved through the global registry. */
export function globalSourceStorageRoot(sourceId: string): string {
  return resolve(globalKnowledgeSourcesRoot(), registeredSourcePath(globalKnowledgeSourceRegistryPath(), sourceId));
}

export function globalSourceRoot(sourceId: string): string {
  return globalSourceStorageRoot(sourceId);
}

export const gameKnowledgeRootEffect = (gameId = "melee"): Effect.Effect<string, Config.ConfigError> => Effect.gen(function* () {
  const override = (yield* envOverride("ORCH_GAME_KNOWLEDGE_ROOT"))
    ?? (yield* envOverride("ORCHESTRATOR_GAME_KNOWLEDGE_ROOT"));
  return override ? overridePath(override) : resolve(gameRoot(gameId), "knowledge");
});

export function gameKnowledgeRoot(gameId = "melee"): string {
  return runSync(gameKnowledgeRootEffect(gameId));
}

export function pastPrsRoot(): string {
  return sourceDataRoot("past_prs");
}

export function sourceDataRoot(sourceId: string): string {
  return resolve(sourceStorageRoot(sourceId), "data");
}

export function knowledgeSourcesRoot(): string {
  return resolve(gameKnowledgeRoot(), "sources");
}

export function sourceRoot(sourceId: string): string {
  return resolve(knowledgeSourcesRoot(), sourceRegistryPath(sourceId));
}

export function sourceStorageRoot(sourceId: string): string {
  return resolve(gameKnowledgeRoot(), "sources", sourceRegistryPath(sourceId));
}

export function codeGraphFunctionsIndexPath(): string {
  return resolve(sourceStorageRoot("code_graph"), "indexes/functions.jsonl");
}

export function knowledgeSourceRegistryPath(): string {
  return resolve(knowledgeSourcesRoot(), "registry.json");
}

export function toolsRoot(): string {
  return toolpackRoot();
}

export function knowledgeToolsRoot(): string {
  return toolsRoot();
}

export function knowledgeToolRegistryPath(): string {
  return toolpackToolRegistryPath();
}

export function toolpacksRoot(): string {
  return resolve(packageRoot(), "toolpacks");
}

export const defaultToolpackIdEffect: Effect.Effect<string, Config.ConfigError> =
  envOverride("ORCH_DEFAULT_TOOLPACK_ID").pipe(Effect.map((id) => id ?? "gamecube-decomp"));

export function defaultToolpackId(): string {
  return runSync(defaultToolpackIdEffect);
}

/** The toolpack's root; ORCH_TOOLPACK_ROOT overrides the default toolpack's root only. */
export const toolpackRootEffect = (toolpackId?: string): Effect.Effect<string, Config.ConfigError> => Effect.gen(function* () {
  const defaultId = yield* defaultToolpackIdEffect;
  const id = toolpackId ?? defaultId;
  const override = yield* envOverride("ORCH_TOOLPACK_ROOT");
  if (override && id === defaultId) return overridePath(override);
  return resolve(toolpacksRoot(), id);
});

export function toolpackRoot(toolpackId = defaultToolpackId()): string {
  return runSync(toolpackRootEffect(toolpackId));
}

export function toolpackRegistryPath(toolpackId = defaultToolpackId()): string {
  return resolve(toolpackRoot(toolpackId), "toolpack.json");
}

export function toolpackToolRegistryPath(toolpackId = defaultToolpackId()): string {
  return resolve(toolpackRoot(toolpackId), "registry.json");
}

export function gameRoot(gameId = "melee"): string {
  return resolve(packageRoot(), "games", gameId);
}

export function gameToolBindingRoot(gameId = "melee"): string {
  return configuredToolPath(gameId, "bindingsRoot") ?? gameLayoutPath(gameRoot(gameId), "config/tools");
}

export function gameSharedToolDataRoot(gameId = "melee"): string {
  return configuredToolPath(gameId, "sharedDataRoot") ?? gameLayoutPath(gameRoot(gameId), "runtime/tool-data");
}

export function gameWorktreeRoot(gameId = "melee", worktreeId = "main"): string {
  return gameLayoutPath(gameRoot(gameId), `workspace/staging/${worktreeId}`);
}

export function gameWorktreeToolCacheRoot(gameId = "melee", worktreeId = "main"): string {
  return configuredToolPath(gameId, "worktreeCacheRoot", worktreeId)
    ?? gameLayoutPath(gameRoot(gameId), `runtime/tool-data/claims/${worktreeId}`);
}

function configuredToolPath(gameId: string, key: string, worktreeId = "main"): string | undefined {
  const root = gameRoot(gameId);
  const descriptorPath = resolve(root, "game.json");
  if (!existsSync(descriptorPath)) return undefined;
  const config = readGameConfigWithLocal(descriptorPath);
  const value = (config.tools as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" && value.trim()
    ? resolve(root, value.replaceAll("{game_id}", gameId).replaceAll("{worktree_id}", worktreeId))
    : undefined;
}

export function resourceGraphRoot(): string {
  return resolve(knowledgeRoot(), "resource_graph");
}

export function resourceGraphEnrichmentsRoot(): string {
  return resolve(resourceGraphRoot(), "enrichments");
}

export function agentSharedStateEnrichmentPath(): string {
  return resolve(resourceGraphEnrichmentsRoot(), "agent_shared_state_lessons.jsonl");
}

export function knowledgeCuratorEnrichmentPath(): string {
  return resolve(resourceGraphEnrichmentsRoot(), "knowledge_curator_updates.jsonl");
}

export function resourceGraphDbPath(): string {
  return resolve(gameRoot("melee"), "graph/graph.sqlite");
}

function sourceRegistryPath(sourceId: string): string {
  return registeredSourcePath(knowledgeSourceRegistryPath(), sourceId);
}

function registeredSourcePath(path: string, sourceId: string): string {
  if (!existsSync(path)) return sourceId;
  const registry = JSON.parse(readFileSync(path, "utf8")) as SourceRegistryFile;
  for (const entry of registry.sources ?? []) {
    const normalized = typeof entry === "string" ? { id: entry, path: entry } : entry;
    if (normalized.id === sourceId) return normalized.path ?? normalized.id;
  }
  return sourceId;
}

/** Knowledge databases live in the canonical game-owned store and index directories. */
export function knowledgeStorePath(root: string): string {
  return gameLayoutPath(root, "store/knowledge.sqlite");
}
export function knowledgeIndexPath(root: string): string {
  return gameLayoutPath(root, "indexes/knowledge-index.sqlite");
}
