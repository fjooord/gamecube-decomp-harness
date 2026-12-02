import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gameKnowledgeRootEffect } from "../../knowledge/paths.js";
import { runSync } from "@server/core/shared/run";
import { type Config, Effect } from "effect";
import { configuredSourcePathEffect, loadGameSourcesEffect } from "../ingest/source-config.js";
import { createEmptyPrArchive, createPastPrsArchive, type PrArchive } from "./pr-archive.js";

/**
 * The past-PR archive of one game: its enabled `pr` source's capture root and
 * upstream, resolved beside the game's knowledge root (as `kg2-index` does).
 * A game without a PR source, or whose descriptor cannot be read, gets an
 * empty archive, never another game's discussion.
 */
export function createGamePastPrsArchive(gameId = "melee"): PrArchive {
  return runSync(createGamePastPrsArchiveEffect(gameId));
}

export const createGamePastPrsArchiveEffect = (gameId = "melee"): Effect.Effect<PrArchive, Config.ConfigError> =>
  Effect.gen(function* () {
    const gameRoot = dirname(resolve(yield* gameKnowledgeRootEffect(gameId)));
    if (!existsSync(resolve(gameRoot, "game.json"))) return createEmptyPrArchive();
    return yield* Effect.gen(function* () {
      const prSource = (yield* loadGameSourcesEffect(gameRoot, gameId))
        .find((source) => source.identity.kind === "pr" && source.configuration.enabled);
      return prSource
        ? createPastPrsArchive(yield* configuredSourcePathEffect(gameRoot, prSource, "capture_root"), prSource.identity.upstream)
        : createEmptyPrArchive();
    }).pipe(Effect.catch(() => Effect.succeed(createEmptyPrArchive())));
  });
