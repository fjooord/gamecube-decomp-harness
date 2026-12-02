import { BOUNDARY_STEP_KEYS } from "../../application/dashboard/boundary-view.js";
import { fromPromise, fromSync, runPromise, tryCatch, type Rejected } from "@server/core/shared/run";
import { Console, Effect } from "effect";

type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

const BOUNDARY_DETAIL_NOT_FOUND = new Set(["epoch", "attempt", "step"]);

export interface DashboardApiRouteDeps {
  availableGames: () => unknown[];
  dashboardEvents: (url: URL) => Response;
  dashboardStreamIntervalMs: number;
  defaultGame: () => unknown;
  defaultGameId: (game: unknown) => string;
  defaultGraphDbPath: (game: unknown) => string;
  defaultRepoRoot: string;
  defaultStateDir: string;
  hotReloadEnabled: boolean;
  hotReloadEvents: () => Response;
  json: JsonResponder;
  packageRoot: string;
  port: number;
  gameDefaults: (game: unknown) => unknown;
  gameToSummary: (game: unknown) => unknown;
  requestPaths: (url: URL, options: { useDefaultGame?: boolean }) => { game?: unknown; stateDir: string };
  runDashboard: (paths: unknown) => Promise<unknown>;
  runDetails: (stateDir: string, runId: string, game: unknown) => unknown;
  boundaryStepDetail: (stateDir: string, runId: string, query: { epochId: string; attempt: number; step: string }) => unknown;
  workerStateTrace: (stateDir: string, runId: string, workerStateId: string) => unknown;
}

function isBoundaryDetailNotFound(detail: unknown): boolean {
  if (detail === null || typeof detail !== "object" || !("notFound" in detail)) return false;
  return BOUNDARY_DETAIL_NOT_FOUND.has((detail as { notFound?: unknown }).notFound as string);
}

export function handleDashboardApiRoute(req: Request, url: URL, deps: DashboardApiRouteDeps): Promise<Response | null> {
  return runPromise(handleDashboardApiRouteEffect(req, url, deps));
}

export const handleDashboardApiRouteEffect = (_req: Request, url: URL, deps: DashboardApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname === "/api/config") {
    return yield* fromSync(() => {
      const selectedGame = url.searchParams.has("gameId")
        ? deps.requestPaths(url, { useDefaultGame: false }).game
        : deps.defaultGame();
      const games = deps.availableGames();
      return deps.json({
        packageRoot: deps.packageRoot,
        defaultRepoRoot: selectedGame ? ((selectedGame as { repoRoot?: string }).repoRoot ?? deps.defaultRepoRoot) : deps.defaultRepoRoot,
        defaultStateDir: selectedGame ? ((selectedGame as { stateDir?: string }).stateDir ?? deps.defaultStateDir) : deps.defaultStateDir,
        defaultGraphDbPath: deps.defaultGraphDbPath(selectedGame),
        defaultGameId: deps.defaultGameId(selectedGame),
        selectedGame: selectedGame ? deps.gameToSummary(selectedGame) : null,
        availableGames: games,
        gameDefaults: deps.gameDefaults(selectedGame),
        port: deps.port,
        hotReload: deps.hotReloadEnabled,
        dashboardStreamIntervalMs: deps.dashboardStreamIntervalMs,
      });
    });
  }
  if (url.pathname === "/api/dev-events") return yield* fromSync(() => deps.hotReloadEvents());
  if (url.pathname === "/api/dashboard/events") return yield* fromSync(() => deps.dashboardEvents(url));
  if (url.pathname === "/api/dashboard") {
    const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
    const dashboard = yield* fromPromise(() => deps.runDashboard(paths));
    return yield* fromSync(() => deps.json(dashboard));
  }
  if (url.pathname === "/api/run/details") {
    const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
    return yield* fromSync(() => deps.json(deps.runDetails(paths.stateDir, url.searchParams.get("runId") || "", paths.game ?? null)));
  }
  if (url.pathname === "/api/run/worker-state-trace") {
    const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
    return yield* fromSync(() => deps.json(deps.workerStateTrace(paths.stateDir, url.searchParams.get("runId") || "", url.searchParams.get("workerStateId") || "")));
  }
  if (url.pathname === "/api/run/boundary-step-detail") {
    const runId = url.searchParams.get("runId") || "";
    const epochId = url.searchParams.get("epochId") || "";
    const attemptParam = url.searchParams.get("attempt") || "";
    const step = url.searchParams.get("step") || "";
    const attempt = Number(attemptParam);
    const validStep = BOUNDARY_STEP_KEYS.includes(step as typeof BOUNDARY_STEP_KEYS[number]);
    if (!runId || !epochId || !validStep || !/^[1-9]\d*$/.test(attemptParam) || !Number.isSafeInteger(attempt)) {
      return yield* fromSync(() => deps.json({ error: "Boundary step detail requires runId, epochId, a positive integer attempt, and step." }, { status: 400 }));
    }
    return yield* tryCatch(
      fromSync(() => {
        const paths = deps.requestPaths(url, { useDefaultGame: true });
        const detail = deps.boundaryStepDetail(paths.stateDir, runId, { epochId, attempt, step });
        const status = isBoundaryDetailNotFound(detail) ? 404 : 200;
        return deps.json(detail, { status });
      }),
      (error) => Console.error("Boundary step detail failed", error).pipe(
        Effect.andThen(fromSync(() => deps.json({ error: "boundary step detail failed" }, { status: 500 }))),
      ),
    );
  }
  return null;
});
