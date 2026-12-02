import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { type SourceConfigError, validateSourceDefinitionsEffect, type SourceDefinition } from "./source-pipeline.js";

/** A game's source configuration is missing, invalid or outside its game root. */
export class GameSourceConfigError extends Data.TaggedError("GameSourceConfigError")<{ readonly message: string }> {}

const configError = (message: string) => new GameSourceConfigError({ message });

/** All references are relative to the game root, including config/sources files. */
export const sourceConfigPathEffect = (gameRoot: string, path: string): Effect.Effect<string, GameSourceConfigError> =>
  Effect.suspend(() => {
    if (isAbsolute(path)) return Effect.fail(configError("Source paths must be relative to their game root"));
    const resolved = resolve(gameRoot, path);
    const local = relative(resolve(gameRoot), resolved);
    if (local === ".." || local.startsWith("../")) return Effect.fail(configError("Source path escapes its game root"));
    return Effect.succeed(resolved);
  });

export function sourceConfigPath(gameRoot: string, path: string): string {
  return runSync(sourceConfigPathEffect(gameRoot, path));
}

export const loadGameSourcesEffect = (
  gameRoot: string,
  gameId: string,
): Effect.Effect<SourceDefinition[], GameSourceConfigError | SourceConfigError | Rejected> => Effect.gen(function* () {
  const descriptor = yield* fromSync(() => JSON.parse(readFileSync(resolve(gameRoot, "game.json"), "utf8")));
  if ((descriptor.id ?? descriptor.game_id) !== gameId) return yield* configError("Game descriptor identity does not match source owner");
  const entries = descriptor.sources ?? descriptor.config?.sources;
  if (!Array.isArray(entries)) return yield* configError(`Game ${gameId} must explicitly declare sources, including an empty array when none are configured`);
  const values: unknown[] = [];
  for (const entry of entries as unknown[]) {
    const value = typeof entry === "string"
      ? yield* sourceConfigPathEffect(gameRoot, entry).pipe(Effect.flatMap((path) => fromSync((): unknown => JSON.parse(readFileSync(path, "utf8")))))
      : entry;
    if (Array.isArray(value)) values.push(...value);
    else values.push(value);
  }
  const sources = values as SourceDefinition[];
  yield* validateSourceDefinitionsEffect(gameId, sources);
  return sources;
});

export function loadGameSources(gameRoot: string, gameId: string): SourceDefinition[] {
  return runSync(loadGameSourcesEffect(gameRoot, gameId));
}

export const configuredSourcePathEffect = (
  gameRoot: string,
  source: SourceDefinition,
  key: string,
): Effect.Effect<string, GameSourceConfigError> => Effect.suspend(() => {
  const path = source.configuration.scope[key];
  if (typeof path !== "string" || !path.trim()) return Effect.fail(configError(`Source ${source.identity.source_id} requires scope.${key}`));
  return sourceConfigPathEffect(gameRoot, path);
});

export function configuredSourcePath(gameRoot: string, source: SourceDefinition, key: string): string {
  return runSync(configuredSourcePathEffect(gameRoot, source, key));
}
