import { resolve } from "node:path";
import { listGames, gameToSummary, resolveGame, type GameRuntimeContext, type GameSummary, type ResolvedGame } from "@server/core/game-registry";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { fromSync, runSync } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

export interface DashboardGameContextService {
  availableGames: () => GameSummary[];
  defaultGame: () => ResolvedGame | null;
  gameDefaults: (game: ResolvedGame | null) => JsonObject | null;
  requestPaths: (url: URL, options?: { useDefaultGame?: boolean }) => GameRuntimeContext;
  resolveDashboardGame: (input: JsonObject, options?: { useDefaultGame?: boolean }) => GameRuntimeContext;
}

export const DashboardGameContextServiceDeps = Schema.Struct({
  defaultRepoRoot: Schema.mutableKey(Schema.String),
  defaultStateDir: Schema.mutableKey(Schema.String),
  packageRoot: Schema.mutableKey(Schema.String)
})
export type DashboardGameContextServiceDeps = typeof DashboardGameContextServiceDeps.Type

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function boolValue(value: unknown): boolean {
  return value === true || value === "true";
}

export function createDashboardGameContextService(deps: DashboardGameContextServiceDeps): DashboardGameContextService {
  function gameDefaults(game: ResolvedGame | null): JsonObject | null {
    if (!game) return null;
    return {
      processName: game.processName,
      baseRef: game.baseRef,
      graphDbPath: game.graphDbPath,
      validation: game.validation,
      dashboard: game.dashboard,
      pr: game.pr,
      knowledge: game.knowledge,
      sandbox: game.sandbox,
    };
  }

  function availableGames(): GameSummary[] {
    try {
      return listGames({ orchestratorRoot: deps.packageRoot });
    } catch (error) {
      uiLog("stderr", `game list failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  function defaultGame(): ResolvedGame | null {
    try {
      return resolveGame({ orchestratorRoot: deps.packageRoot, useDefaultGame: true });
    } catch {
      return null;
    }
  }

  function resolveDashboardGame(input: JsonObject, options: { useDefaultGame?: boolean } = {}): GameRuntimeContext {
    return runSync(resolveDashboardGameEffect(input, options));
  }

  const resolveDashboardGameEffect = (input: JsonObject, options: { useDefaultGame?: boolean } = {}) => Effect.gen(function* () {
    const gameId = stringValue(input.gameId).trim();
    const usePathOverrides = boolValue(input.usePathOverrides);
    if (gameId || options.useDefaultGame) {
      // An explicit game that does not resolve fails the request; a default game that does not resolve falls back to paths.
      const resolved = yield* fromSync(() => resolveGame({
          orchestratorRoot: deps.packageRoot,
          gameId: gameId || undefined,
          useDefaultGame: !gameId && options.useDefaultGame === true,
          explicitOverrides: usePathOverrides
            ? {
                repoRoot: stringValue(input.repoRoot) || undefined,
                stateDir: stringValue(input.stateDir) || undefined,
                graphDb: stringValue(input.graphDbPath, stringValue(input.graphDb)) || undefined,
              }
            : undefined,
      })).pipe(Effect.catch((error) => (gameId ? Effect.fail(error) : Effect.succeed(null))));
      if (resolved) {
        const game = resolved;
        const context: GameRuntimeContext = {
          game,
          repoRoot: game.repoRoot,
          stateDir: game.stateDir,
          graphDbPath: game.graphDbPath,
          usePathOverrides,
        };
        return context;
      }
    }

    const fallback: GameRuntimeContext = {
      game: null,
      repoRoot: resolve(stringValue(input.repoRoot, deps.defaultRepoRoot)),
      stateDir: resolve(stringValue(input.stateDir, deps.defaultStateDir)),
      graphDbPath: resolve(stringValue(input.graphDbPath, stringValue(input.graphDb, "")) || resolve(deps.defaultStateDir, "knowledge-graph.sqlite")),
      usePathOverrides: true,
    };
    return fallback;
  });

  function requestPaths(url: URL, options: { useDefaultGame?: boolean } = {}): GameRuntimeContext {
    return resolveDashboardGame(
      {
        gameId: url.searchParams.get("gameId") ?? "",
        repoRoot: url.searchParams.get("repoRoot") ?? "",
        stateDir: url.searchParams.get("stateDir") ?? "",
        graphDbPath: url.searchParams.get("graphDbPath") ?? url.searchParams.get("graphDb") ?? "",
        usePathOverrides: url.searchParams.get("usePathOverrides") ?? "",
      },
      options,
    );
  }

  return {
    availableGames,
    defaultGame,
    gameDefaults,
    requestPaths,
    resolveDashboardGame,
  };
}

export { gameToSummary };
