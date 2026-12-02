import { setRunDesiredWorkersLive, updatePreparedRunConfiguration } from "@server/core/harness-runtime/run-state/runs";
import { handleHarnessApiRoute, reconcileDesiredHarnessRun, type HarnessControlDeps } from "@server/api/routes/harness.js";
import { getHarnessState } from "@server/core/harness-state/state.js";
import { observeUpstreamDrift } from "@server/core/harness-state/upstream-drift.js";
import { parseBaseRef } from "@server/core/harness-runtime/phases/sync/upstream.js";
import { randomUUID } from "node:crypto";
import { resolveOrchestratorLayout } from "@server/core/config/orchestrator";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { handleAgentsApiRoute } from "@server/api/routes/agents";
import { createCampaignStatusService } from "@server/application/dashboard/campaign-status";
import { createDashboardKernelRuntimeService } from "@server/infrastructure/kernel/runtime";
import { createOperationStateService } from "@server/application/dashboard/operation-state";
import { createDashboardGameContextService, gameToSummary } from "@server/application/dashboard/game-context";
import {
  createDashboardReadModel,
  getHarnessStateView,
  gameRunActionState,
  type ActionProjection,
} from "@server/application/dashboard/read-model";
import { latestChildDirectory, latestPrSplitPlanSummary } from "@server/core/harness-runtime/phases/pr/artifacts";
import { createPrRecordsService } from "@server/core/harness-runtime/phases/pr/pr-records";
import { createSavePointRuntime } from "@server/core/harness-runtime/phases/pr/save-points-runtime";
import { handleHandoffApiRoute } from "@server/api/routes/handoff";
import { handleKernelApiRoute, handleKernelReadRoute } from "@server/api/routes/kernel";
import { handleKnowledgeApiRoute } from "@server/api/routes/knowledge";
import { handleKnowledgeV2ApiRoute } from "@server/api/routes/knowledge-v2";
import { handleEventsApiRoute } from "@server/api/routes/events";
import { createStandardsService } from "@server/core/knowledge/standards";
import { sourceRoot } from "@server/core/knowledge";
import {
  listGameEventCorrelations,
  queryGameEvents,
  queryGameEventsDescending,
  reconstructGameEvents,
  type GameEventDescendingQueryInput,
  type GameEventQueryInput,
  type GameEventReconstructionPageOptions,
} from "@server/core/harness-state/event-query";
import {
  buildGameKernelTraceQuery,
  enrichGameEventReconstructionFromKernelReader,
  kernelTraceLinkagesFromObservations,
  readKernelTraceLinkagesFromConfiguredReader,
  readGameKernelAppSessionIds,
  type KernelTraceDatabase,
  type KernelTraceEventObservation,
  type KernelTraceLinkage,
} from "@server/core/harness-state/kernel-links";
import { createProcessControlRuntime } from "@server/core/harness-runtime/phases/running/process-control/runtime";
import { createRunControlRuntime } from "@server/core/harness-runtime/phases/running/run-control-runtime";
import { handleProcessControlApiRoute } from "@server/api/routes/process-control";
import { createProcessStatusService } from "@server/application/dashboard/process-status";
import { latestRunId } from "@server/core/harness-runtime/run-state/latest-run";
import { getRun } from "@server/core/harness-runtime/run-state";
import { handleRunsApiRoute } from "@server/api/routes/runs";
import { initRunCommand } from "@server/core/harness-runtime/phases/running/service/init-run-command.js";
import { handleDashboardApiRoute } from "@server/api/routes/dashboard";
import { handleSyncApiRoute } from "@server/api/routes/sync";
import { createSyncRuntime } from "@server/core/harness-runtime/phases/sync/runtime";
import { activateRun } from "@server/core/harness-runtime/phases/running/run-control";
import { createValidationRuntime } from "@server/core/validation/runtime";
import { handleValidationApiRoute } from "@server/api/routes/validation";
import { handleEvidenceReviewsApiRoute } from "@server/api/routes/evidence-reviews";
import { decideEvidenceReview, listEvidenceReviews } from "@server/core/harness-runtime/run-state/evidence-reviews";
import { steeringApprovalsPath } from "@server/core/agent-catalog/agents/running/worker/steering-validation";
import { createManagedProcessController, type ManagedProcessController } from "@server/infrastructure/process-control/managed-process-controller";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { openState } from "@server/core/orchestrator-state";
import { createUiCommandRunner } from "@server/infrastructure/shell/ui-command-runner";
import { localFontResponse } from "@server/infrastructure/http/local-fonts";
import type { GameRuntimeContext, GameSummary, ResolvedGame } from "@server/core/game-registry";
import { loadKernelAgentsPayload } from "@server/core/agent-catalog/kernel-preview";
import { Config, Data, Effect, Schema } from "effect";
import { fromPromise, fromSync, reason, Rejected, runPromise, runSync } from "@server/core/shared/run";

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

const packageRoot = resolve(import.meta.dir, "../../../../..");
const defaultRepoRoot = packageRoot;
const defaultStateDir = resolveOrchestratorLayout(packageRoot).stateDir;
const serverJobPath = resolve(packageRoot, "apps/server/src/job-runner.ts");
const builtStaticRoot = resolve(packageRoot, "apps/frontend/dist");
const staticRoot = builtStaticRoot;
const { port, hotReloadEnabled, dashboardStreamIntervalMs } = runSync(
  Effect.gen(function* () {
    const portValue = yield* Config.String("ORCH_UI_PORT").pipe(Config.withDefault("8787"));
    const hotReload = yield* Config.String("ORCH_UI_HOT_RELOAD").pipe(Config.withDefault(""));
    const interval = yield* Config.String("ORCH_UI_DASHBOARD_INTERVAL_MS").pipe(Config.withDefault("2500"));
    return {
      port: Number(portValue),
      hotReloadEnabled: /^(1|true|yes)$/i.test(hotReload),
      dashboardStreamIntervalMs: Math.max(500, Math.trunc(Number(interval)) || 2500),
    };
  }),
);

/**
 * A dashboard request the server refuses: a missing game or run, a state that
 * blocks the action, or a failed child command. The route turns its message
 * (and `status`, when set) into the JSON error response, as it did the old throw.
 */
export class DashboardRequestError extends Data.TaggedError("DashboardRequestError")<{
  readonly message: string;
  readonly status?: number;
}> {}

const refuse = (message: string) => new DashboardRequestError({ message });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Open the orchestrator state store (core/orchestrator-state, a later slice), use it, and always close it. */
const withStore = <A, E>(stateDir: string, use: (store: ReturnType<typeof openState>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(fromSync(() => openState(stateDir)), use, (store) => Effect.sync(() => store.db.close()));

const hotReloadClients = new Map<ReadableStreamDefaultController<Uint8Array>, ReturnType<typeof setInterval>>();
const hotReloadEncoder = new TextEncoder();
const hotReloadFilePattern = /\.(css|html|js|json|svg|png|jpe?g|webp)$/i;
let hotReloadVersion = 0;
let hotReloadTimer: ReturnType<typeof setTimeout> | null = null;
let hotReloadWatcher: FSWatcher | null = null;

let processController: ManagedProcessController;

function activeHarnessId(stateDir: string, gameId: string): string | null {
  return runSync(withStore(stateDir, (store) => fromSync(() => getHarnessState(store.db, gameId)?.identity.harness_id ?? null)));
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

function compactTraceJson(req: Request, data: unknown): Response {
  const body = JSON.stringify(data);
  if (!req.headers.get("accept-encoding")?.includes("gzip")) {
    return new Response(body, {
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
        vary: "Accept-Encoding",
      },
    });
  }
  const compressed = Bun.gzipSync(Buffer.from(body));
  return new Response(compressed, {
    headers: {
      "cache-control": "no-store",
      "content-encoding": "gzip",
      "content-length": String(compressed.byteLength),
      "content-type": "application/json; charset=utf-8",
      vary: "Accept-Encoding",
    },
  });
}

function text(data: string, init: ResponseInit = {}): Response {
  return new Response(data, {
    ...init,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

function staticFile(path: string): Response {
  return new Response(Bun.file(path), {
    headers: {
      "cache-control": "no-store, max-age=0",
      expires: "0",
      pragma: "no-cache",
    },
  });
}

function sendHotReloadEvent(controller: ReadableStreamDefaultController<Uint8Array>, event: string, data: JsonObject = {}): void {
  controller.enqueue(hotReloadEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
}

function closeHotReloadClient(controller: ReadableStreamDefaultController<Uint8Array>): void {
  const ping = hotReloadClients.get(controller);
  if (ping) clearInterval(ping);
  hotReloadClients.delete(controller);
}

function broadcastHotReload(path: string): void {
  hotReloadVersion += 1;
  const data = { version: hotReloadVersion, path, at: new Date().toISOString() };
  for (const controller of hotReloadClients.keys()) {
    try {
      sendHotReloadEvent(controller, "reload", data);
    } catch {
      closeHotReloadClient(controller);
    }
  }
}

function scheduleHotReload(filename: string | Buffer | null): void {
  const path = typeof filename === "string" ? filename : filename?.toString() ?? "static";
  if (path !== "static" && !hotReloadFilePattern.test(path)) return;
  if (hotReloadTimer) clearTimeout(hotReloadTimer);
  hotReloadTimer = setTimeout(() => {
    hotReloadTimer = null;
    broadcastHotReload(path || "static");
  }, 900);
}

function ensureHotReloadWatcher(): void {
  if (!hotReloadEnabled || hotReloadWatcher) return;
  try {
    const watchRoot = existsSync(builtStaticRoot) ? builtStaticRoot : staticRoot;
    hotReloadWatcher = watch(watchRoot, { persistent: false }, (_eventType, filename) => scheduleHotReload(filename));
  } catch (error) {
    uiLog("stderr", `hot reload watcher failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function hotReloadEvents(): Response {
  if (!hotReloadEnabled) return json({ error: "hot reload disabled" }, { status: 404 });
  ensureHotReloadWatcher();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      const ping = setInterval(() => {
        try {
          controller.enqueue(hotReloadEncoder.encode(`: ping ${Date.now()}\n\n`));
        } catch {
          closeHotReloadClient(controller);
        }
      }, 15_000);
      hotReloadClients.set(controller, ping);
      controller.enqueue(hotReloadEncoder.encode("retry: 1000\n"));
      sendHotReloadEvent(controller, "ready", { version: hotReloadVersion });
    },
    cancel() {
      if (controllerRef) closeHotReloadClient(controllerRef);
    },
  });
  return new Response(stream, {
    headers: {
      "cache-control": "no-cache",
      connection: "keep-alive",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
}

const gameContext = createDashboardGameContextService({
  defaultRepoRoot,
  defaultStateDir,
  packageRoot,
});

processController = createManagedProcessController({
  packageRoot,
  gameToSummary: (game) => gameToSummary(game as ResolvedGame) as unknown as JsonObject,
});

const commandRunner = createUiCommandRunner({ packageRoot });
const operationState = createOperationStateService();

const kernelRuntime = createDashboardKernelRuntimeService({
  activeHarnessId,
  env: Bun.env as Record<string, string | undefined>,
  json,
  latestRunId,
  packageRoot,
  port,
  stateDir: gameContext.defaultGame()?.stateDir ?? defaultStateDir,
});

function gameKernelTraceHref(
  gameId: string,
  appSessionId: string,
  containerId: string,
): string {
  const params = new URLSearchParams({
    gameId,
    traceId: appSessionId,
    containerId,
  });
  return `/workspace/trace?${params.toString()}`;
}

const kernelTraceRowText = (value: unknown, field: string) =>
  typeof value !== "string" || !value.trim()
    ? Effect.fail(refuse(`Kernel trace row has invalid ${field}`))
    : Effect.succeed(value.trim());

interface KernelTraceRow {
  appSessionId: unknown;
  containerId: unknown;
  eventData: unknown;
  kernelEventId: unknown;
}

/** Reads the kernel trace rows of a game's events (the reader lives in core/harness-state, a later slice). */
function readKernelTraceLinkages(
  gameId: string,
  gameEventIds: readonly string[],
  appSessionIds: readonly string[],
): Promise<readonly KernelTraceLinkage[]> {
  return readKernelTraceLinkagesFromConfiguredReader(
    kernelRuntime.databaseUrl(),
    appSessionIds,
    gameEventIds,
    () => kernelRuntime.runtime(),
    (current) =>
      runPromise(
        Effect.gen(function* () {
          const db = current.db as KernelTraceDatabase;
          const rows = yield* fromPromise(() => buildGameKernelTraceQuery(db, gameId, gameEventIds, appSessionIds));
          const kernelRows: ReadonlyArray<KernelTraceRow> = rows;
          const observations = yield* Effect.forEach(kernelRows, (row) =>
            Effect.gen(function* () {
              const appSessionId = yield* kernelTraceRowText(row.appSessionId, "app_session_id");
              const containerId = yield* kernelTraceRowText(row.containerId, "container_id");
              const kernelEventId = yield* kernelTraceRowText(row.kernelEventId, "id");
              return {
                app_session_id: appSessionId,
                container_id: containerId,
                event_data: row.eventData,
                kernel_event_id: kernelEventId,
                trace_url: gameKernelTraceHref(gameId, appSessionId, containerId),
              } satisfies KernelTraceEventObservation;
            }));
          return yield* fromPromise(() => kernelTraceLinkagesFromObservations(observations, gameId, gameEventIds));
        }),
      ),
  );
}

const gameEventDatabase = <T>(stateDir: string, read: (db: Database) => T): Effect.Effect<T, DashboardRequestError | Rejected> => {
  const databasePath = resolve(stateDir, "orchestrator.sqlite");
  if (!existsSync(databasePath)) return Effect.fail(refuse("Game event database is unavailable"));
  return Effect.acquireUseRelease(
    fromSync(() => new Database(databasePath, { readonly: true })),
    (db) => fromSync(() => read(db)),
    (db) => Effect.sync(() => db.close()),
  );
};

function readGameEventDatabase<T>(stateDir: string, read: (db: Database) => T): T {
  return runSync(gameEventDatabase(stateDir, read));
}

const eventReadApi = {
  queryEvents(stateDir: string, input: GameEventQueryInput) {
    return readGameEventDatabase(stateDir, (db) => queryGameEvents(db, input));
  },
  queryEventsDescending(stateDir: string, input: GameEventDescendingQueryInput) {
    return readGameEventDatabase(stateDir, (db) => queryGameEventsDescending(db, input));
  },
  listCorrelations(stateDir: string, gameId: string) {
    return readGameEventDatabase(stateDir, (db) => listGameEventCorrelations(db, gameId));
  },
  reconstructEvents(
    stateDir: string,
    gameId: string,
    correlationId: string,
    options: GameEventReconstructionPageOptions,
  ) {
    return runPromise(
      Effect.gen(function* () {
        const kernelConfigured = Boolean(kernelRuntime.databaseUrl()?.trim());
        const { reconstruction, appSessionIds } = yield* gameEventDatabase(stateDir, (db) => ({
          reconstruction: reconstructGameEvents(db, gameId, correlationId, options),
          appSessionIds: kernelConfigured
            ? readGameKernelAppSessionIds(db, gameId)
            : [],
        }));
        return yield* fromPromise(() =>
          enrichGameEventReconstructionFromKernelReader(
            reconstruction,
            (gameEventIds) => readKernelTraceLinkages(gameId, gameEventIds, appSessionIds),
          ));
      }),
    );
  },
};

export function closeKernelRuntimeForTests(): Promise<void> {
  return runPromise(
    Effect.gen(function* () {
      if (harnessReconcileTimer) clearInterval(harnessReconcileTimer);
      harnessReconcileTimer = undefined;
      yield* fromPromise(() => kernelRuntime.closeForTests());
    }),
  );
}

export function reconcileSyncStartup(): Promise<void> {
  return runPromise(fromPromise(() => syncRuntime.reconcileStartup({})).pipe(Effect.asVoid));
}

const campaignStatus = createCampaignStatusService({
  outputTail: commandRunner.outputTail,
  runGit: commandRunner.runGit,
});

const savePoints = createSavePointRuntime({
  invalidateCampaignCache: campaignStatus.invalidateCampaignCache,
  outputTail: commandRunner.outputTail,
  resolveDashboardGame: gameContext.resolveDashboardGame,
  runCli: commandRunner.runCli,
  serverJobPath,
});

const syncRuntime = createSyncRuntime({
  hasActiveProcess: (stateDir) => processController.hasActiveProcess(stateDir),
  packageRoot,
  resolveDashboardGame: gameContext.resolveDashboardGame,
  runGit: commandRunner.runGit,
  sourceRoot,
  stopManaged: (body) => processControlRuntime.stopManaged(body),
  withOperation: operationState.withOperation,
  submitWorkflowEvent: (paths, input) =>
    kernelRuntime.submitWorkflowEvent(paths as GameRuntimeContext, input),
});

const prRecords = createPrRecordsService({
  latestChildDirectory,
  latestPrSplitPlanSummary,
  latestRunId,
  localPrepOperationRunning: () => {
    const operation = operationState.getOperation();
    return Boolean(
      operation?.status === "running"
      && (operation.name === "prepare-local-pr" || operation.name === "prepare-local-batch"),
    );
  },
});

const processStatusService = createProcessStatusService({
  defaultStateDir,
  getOperationSnapshot: operationState.getOperationSnapshot,
  processController,
});

const processControlRuntime = createProcessControlRuntime({
  json,
  processController,
  processStatus: processStatusService.processStatus,
  gameToSummary,
  resolveDashboardGame: gameContext.resolveDashboardGame,
  runCli: commandRunner.runCli,
  serverJobPath,
});

const runControlRuntime = createRunControlRuntime({
  hasActiveLeaseProcess: (stateDir, leaseId) => processController.hasActiveLeaseProcess(stateDir, leaseId),
  hasActiveProcess: (stateDir) => processController.hasActiveProcess(stateDir),
  resolveDashboardGame: gameContext.resolveDashboardGame,
  stopManaged: processControlRuntime.stopManaged,
});

function runActionProjection(
  body: JsonObject,
  actionId: Extract<ActionProjection["action_id"], `run.${string}`>,
): ActionProjection {
  return runSync(
    Effect.gen(function* () {
      const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: true }));
      const bodyGameId = typeof body.gameId === "string" ? body.gameId.trim() : "";
      const gameId = paths.game?.gameId ?? bodyGameId;
      if (!gameId) return yield* refuse(`Cannot game ${actionId} without a game id`);
      const runId = typeof body.runId === "string" && body.runId.trim() ? body.runId.trim() : undefined;
      const action = yield* withStore(paths.stateDir, (store) =>
        fromSync(() =>
          gameRunActionState(store, gameId, {
            hasActiveProcess: (stateDir) => processController.hasActiveProcess(stateDir),
            ...(runId === undefined ? {} : { runId }),
          }).availableActions.find((candidate) => candidate.action_id === actionId)));
      if (!action) return yield* refuse(`Missing ${actionId} action projection`);
      return action;
    }),
  );
}

const standards = createStandardsService({
  gameDefaults: gameContext.gameDefaults,
  gameToSummary,
});

const validationRuntime = createValidationRuntime({
  gameToSummary,
  resolveDashboardGame: gameContext.resolveDashboardGame,
});

const dashboardReadModel = createDashboardReadModel({
  buildPrRecordsView: prRecords.buildPrRecordsView,
  campaignStatus: campaignStatus.campaignStatus,
  hasActiveProcess: (stateDir) => processController.hasActiveProcess(stateDir),
  processStatus: processStatusService.processStatus,
  gameToSummary,
  refreshSyncUpstreamObservation: (paths, observedUpstream) => syncRuntime.refreshObservation({
    observedUpstream,
    gameId: paths.game?.gameId,
    repoRoot: paths.repoRoot,
    stateDir: paths.stateDir,
    usePathOverrides: true,
  }),
});

function dashboardEvents(url: URL): Response {
  const paths = gameContext.requestPaths(url, { useDefaultGame: true });
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let lastSignature = "";
  let closed = false;
  let inFlight = false;

  const send = (event: string, data: JsonObject): void => {
    if (!controllerRef || closed) return;
    controllerRef.enqueue(hotReloadEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };

  /** Push the dashboard, or a tick when it did not change; a failure becomes a dashboard-error event. */
  const pushDashboard = (force = false): Promise<void> => {
    if (!controllerRef || closed || inFlight) return Promise.resolve();
    inFlight = true;
    return runPromise(
      Effect.gen(function* () {
        const dashboard = yield* fromPromise(() => dashboardReadModel.runDashboard(paths));
        const signature = dashboardReadModel.dashboardStableSignature(dashboard);
        const payload = JSON.stringify(dashboard);
        if (force || signature !== lastSignature) {
          lastSignature = signature;
          controllerRef?.enqueue(hotReloadEncoder.encode(`event: dashboard\ndata: ${payload}\n\n`));
        } else {
          send("dashboard-tick", dashboardReadModel.dashboardTick(dashboard));
        }
      }).pipe(
        Effect.catchCause((cause) => Effect.sync(() => send("dashboard-error", { error: errorText(reason(cause)) }))),
        Effect.ensuring(Effect.sync(() => { inFlight = false; })),
      ),
    );
  };

  const close = (): void => {
    closed = true;
    if (interval) clearInterval(interval);
    interval = null;
    controllerRef = null;
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      controller.enqueue(hotReloadEncoder.encode("retry: 1000\n"));
      send("ready", { intervalMs: dashboardStreamIntervalMs });
      void pushDashboard(true);
      interval = setInterval(() => {
        void pushDashboard(false);
      }, dashboardStreamIntervalMs);
    },
    cancel() {
      close();
    },
  });

  return new Response(stream, {
    headers: {
      "cache-control": "no-cache",
      connection: "keep-alive",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
}

const checkpointRunEffect = Effect.fn("checkpointRun")(function* (body: JsonObject) {
  const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: true }));
  const runId = typeof body.runId === "string" && body.runId.trim()
    ? body.runId.trim()
    : latestRunId(paths.stateDir);
  if (!runId) return yield* refuse("No run found. Initialize a run before creating a checkpoint.");
  if (processController.hasActiveProcess(paths.stateDir).active) {
    return yield* refuse("Checkpoint cannot start while the managed run process is active.");
  }
  const run = yield* withStore(paths.stateDir, (store) => fromSync(() => getRun(store, runId)));
  if (!run) return yield* refuse(`Run not found: ${runId}`);

  const command = ["bun", serverJobPath];
  if (paths.game) command.push("--game", paths.game.gameId);
  command.push(
    "--repo-root",
    paths.repoRoot,
    "--state-dir",
    paths.stateDir,
    "checkpoint-run",
    "--run-id",
    runId,
  );
  const result = yield* fromPromise(() => commandRunner.runCli(command));
  if (result.exitCode !== 0) {
    return yield* refuse(`Run checkpoint failed (${result.exitCode}): ${commandRunner.outputTail(result.stderr || result.stdout, 800)}`);
  }
  const checkpoint = yield* fromSync(() => savePoints.parseCliJsonOutput(result.stdout));
  const savePoint = yield* fromPromise(() => savePoints.boundarySavePoint(paths, "checkpoint", `run ${runId} checkpoint`));
  return {
    game: paths.game ? gameToSummary(paths.game) : null,
    ...checkpoint,
    savePoint,
  } satisfies JsonObject;
});

function checkpointRun(body: JsonObject): Promise<JsonObject> {
  return runPromise(checkpointRunEffect(body));
}

const resumeRunEffect = Effect.fn("resumeRun")(function* (body: JsonObject) {
  const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: true }));
  const runId = typeof body.runId === "string" && body.runId.trim()
    ? body.runId.trim()
    : latestRunId(paths.stateDir);
  if (!runId) return yield* refuse("No run found. Initialize a run before resuming.");
  return yield* withStore(paths.stateDir, (store) =>
    Effect.gen(function* () {
      const currentRun = yield* fromSync(() => getRun(store, runId));
      if (!currentRun) return yield* refuse(`Run not found: ${runId}`);
      const gameId = paths.game?.gameId ?? currentRun.gameId;
      if (!gameId) return yield* refuse(`Run ${runId} cannot resume without a game id`);
      const commandId = typeof body.commandId === "string" && body.commandId.trim()
        ? body.commandId.trim()
        : `command-run-resume-${randomUUID()}`;
      const { run } = yield* fromSync(() =>
        activateRun({
          actor: "operator",
          commandId,
          gameId,
          reason: "operator resumed run",
          runId,
          store,
        }));
      uiLog("ui", `run ${runId} resumed`);
      return {
        resumed: true,
        game: paths.game ? gameToSummary(paths.game) : null,
        repoRoot: paths.repoRoot,
        stateDir: paths.stateDir,
        run,
      } satisfies JsonObject;
    }));
});

function resumeRun(body: JsonObject): JsonObject {
  return runSync(resumeRunEffect(body));
}

/**
 * The /api routes. Each route module (api/, a later slice) answers or passes
 * with null; the first answer wins. Every call into a route goes through the
 * fromPromise boundary wrapper.
 */
const handleApi = Effect.fn("handleApi")(function* (req: Request, url: URL) {
  const localFont = localFontResponse(req, url);
  if (localFont) return localFont;

  const events = yield* fromPromise(() => handleEventsApiRoute(req, url, {
    json,
    gameContext,
    queryEvents: eventReadApi.queryEvents,
    queryEventsDescending: eventReadApi.queryEventsDescending,
    listCorrelations: eventReadApi.listCorrelations,
    reconstructEvents: eventReadApi.reconstructEvents,
  }));
  if (events) return events;

  const sync = yield* fromPromise(() => handleSyncApiRoute(req, url, {
    action: syncRuntime.action,
    cancel: syncRuntime.cancel,
    json,
    publish: syncRuntime.publish,
    recover: syncRuntime.recover,
    resolveConflict: syncRuntime.resolveConflict,
    start: syncRuntime.start,
  }));
  if (sync) return sync;

  const dashboard = yield* fromPromise(() => handleDashboardApiRoute(req, url, {
    availableGames: gameContext.availableGames,
    dashboardEvents,
    dashboardStreamIntervalMs,
    defaultGraphDbPath: (game) => (game as ResolvedGame | null)?.graphDbPath ?? resolve(defaultStateDir, "knowledge-graph.sqlite"),
    defaultGame: gameContext.defaultGame,
    defaultGameId: (game) => (game as ResolvedGame | null)?.gameId ?? "",
    defaultRepoRoot,
    defaultStateDir,
    hotReloadEnabled,
    hotReloadEvents,
    json,
    packageRoot,
    port,
    gameDefaults: (game) => gameContext.gameDefaults(game as ResolvedGame | null),
    gameToSummary: (game) => gameToSummary(game as ResolvedGame),
    requestPaths: gameContext.requestPaths,
    runDashboard: (paths) => dashboardReadModel.runDashboard(paths as GameRuntimeContext),
    runDetails: (stateDir, runId, game) => dashboardReadModel.runDetails(stateDir, runId, game as ResolvedGame | null),
    boundaryStepDetail: (stateDir, runId, query) => dashboardReadModel.boundaryStepDetail(stateDir, runId, query),
    workerStateTrace: (stateDir, runId, workerStateId) => dashboardReadModel.workerStateTrace(stateDir, runId, workerStateId),
  }));
  if (dashboard) return dashboard;

  const kernel = yield* fromPromise(() => handleKernelApiRoute(url, {
    json,
    kernelReadApiResponse: kernelRuntime.readApiResponse,
    kernelRuntimeRequired: kernelRuntime.kernelRuntimeRequired,
    kernelStatus: kernelRuntime.status,
    kernelTraceJson: (data) => compactTraceJson(req, data),
    kernelWorkerTrace: kernelRuntime.workerTrace,
  }));
  if (kernel) return kernel;

  const agents = yield* fromPromise(() => handleAgentsApiRoute(url, {
    json,
    loadKernelAgentsPayload: (paths, options) => loadKernelAgentsPayload(paths as GameRuntimeContext, options),
    requestPaths: gameContext.requestPaths,
  }));
  if (agents) return agents;

  const knowledge = yield* fromPromise(() => handleKnowledgeApiRoute(req, url, {
    action: (body) =>
      runSync(
        Effect.gen(function* () {
          const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: true }));
          const gameId = paths.game?.gameId ?? (typeof body.gameId === "string" ? body.gameId.trim() : "");
          if (!gameId) return yield* refuse("Cannot resolve knowledge.process without a game id");
          const action = yield* withStore(paths.stateDir, (store) =>
            fromSync(() => getHarnessStateView(store, gameId).available_actions.find(
              (candidate) => candidate.action_id === "knowledge.process",
            )));
          if (!action || action.action_id !== "knowledge.process") return yield* refuse("Missing knowledge.process action projection");
          return {
            ...action,
            action_id: "knowledge.process" as const,
            subject_kind: "game" as const,
            confirmation_required: false as const,
          };
        }),
      ),
    applyStandardEdit: (edit, game) => standards.applyStandardEdit(edit, game as ResolvedGame | null),
    json,
    loadStandardsPayload: (game) => standards.loadStandardsPayload(game as ResolvedGame | null),
    requestPaths: gameContext.requestPaths,
    // The legacy absorption lane was retired, so there is no queued work to process.
    triggerBackgroundKnowledgeProcess: () => Promise.resolve({ outcome: "empty", jobId: null, revision: null }),
  }));
  if (knowledge) return knowledge;

  const knowledgeV2 = yield* fromPromise(() => handleKnowledgeV2ApiRoute(req, url, { json }));
  if (knowledgeV2) return knowledgeV2;

  const harnessControl = yield* fromPromise(() => handleHarnessApiRoute(req, url, harnessControlDeps));
  if (harnessControl) return harnessControl;

  const processControl = yield* fromPromise(() => handleProcessControlApiRoute(req, url, {
    json,
    processStatus: (stateDir, game) => processStatusService.processStatus(stateDir, game as ResolvedGame | null),
    requestPaths: gameContext.requestPaths,
    runActionProjection,
    startManagedProcess: processControlRuntime.startManagedProcess,
    stopManaged: processControlRuntime.stopManaged,
  }));
  if (processControl) return processControl;

  const handoff = yield* fromPromise(() => handleHandoffApiRoute(req, url, {
    checkpointRun,
    createSavePoint: savePoints.createSavePoint,
    json,
  }));
  if (handoff) return handoff;

  if (url.pathname === "/api/run/configuration" && (req.method === "GET" || req.method === "POST")) {
    const body: JsonObject = req.method === "GET" ? Object.fromEntries(url.searchParams) : yield* fromPromise(() => req.json());
    const gameId = body.gameId;
    if (typeof gameId !== "string" || !gameId.trim()) return json({ error: "gameId is required" }, { status: 400 });
    const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body));
    // Every failure inside the store is a 409 with its message, as before.
    return yield* withStore(paths.stateDir, (store) =>
      Effect.gen(function* () {
        const harness = yield* fromSync(() => getHarnessState(store.db, gameId));
        const runId = harness?.history.run_id;
        if (!runId) return yield* refuse("Initialize a Run before saving settings");
        if (req.method === "GET") return json({ run: yield* fromSync(() => getRun(store, runId)) });
        const settings = body.settings;
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) return yield* refuse("settings must be an object");
        const profile = (settings as JsonObject).sandbox_profile;
        if (profile && !paths.game?.sandbox.profiles[String(profile)]) return yield* refuse("Unknown sandbox profile");
        const run = yield* fromSync(() =>
          updatePreparedRunConfiguration(store, runId, body.expectedRevision as number, settings as JsonObject, `run-config-${randomUUID()}`, {
            hasActiveProcess: (stateDir) => processController.hasActiveProcess(stateDir),
          }));
        return json({ run });
      }).pipe(Effect.catchCause((cause) => Effect.succeed(json({ error: errorText(reason(cause)) }, { status: 409 })))));
  }

  const runs = yield* fromPromise(() => handleRunsApiRoute(req, url, {
    cancelRun: runControlRuntime.cancel,
    forceReleaseLease: runControlRuntime.forceReleaseLease,
    hardStopRun: runControlRuntime.hardStop,
    json,
    recoverRun: runControlRuntime.recover,
    resumeRun: (body) =>
      runPromise(
        Effect.gen(function* () {
          const resumed = yield* resumeRunEffect(body);
          const response = yield* fromPromise(() => processControlRuntime.startManagedProcess(body));
          const process = (yield* fromPromise(() => response.json()).pipe(Effect.orElseSucceed(() => null))) as JsonObject | null;
          if (!response.ok) {
            return yield* refuse(
              typeof process?.error === "string"
                ? process.error
                : `Run process restart failed with HTTP ${response.status}`,
            );
          }
          return { ...resumed, process };
        }),
      ),
    runActionProjection,
    setDesiredWorkers: (body) =>
      runSync(
        Effect.gen(function* () {
          const stateDir = (yield* fromSync(() => gameContext.resolveDashboardGame(body))).stateDir;
          return yield* withStore(stateDir, (store) =>
            Effect.gen(function* () {
              const runId = (yield* fromSync(() => getHarnessState(store.db, String(body.gameId))))?.history.run_id;
              if (!runId) return yield* refuse("Initialize a Run before changing workers");
              const { previousDesiredWorkers, run } = yield* fromSync(() =>
                setRunDesiredWorkersLive(store, runId, Number(body.workers), {
                  commandId: `run-desired-workers-${randomUUID()}`,
                }));
              return { runId, previousDesiredWorkers, desiredWorkers: run.desiredWorkers, run };
            }));
        }),
      ),
  }));
  if (runs) return runs;

  const validation = yield* fromPromise(() => handleValidationApiRoute(req, url, {
    json,
    runReportNow: validationRuntime.runReportNow,
  }));
  if (validation) return validation;

  const evidenceReviews = yield* fromPromise(() => handleEvidenceReviewsApiRoute(req, url, {
    json,
    listReviews: ({ url: requestUrl, gameId, status }) =>
      runSync(
        Effect.gen(function* () {
          const stateDir = (yield* fromSync(() => gameContext.requestPaths(requestUrl, { useDefaultGame: false }))).stateDir;
          return yield* withStore(stateDir, (store) =>
            fromSync(() => listEvidenceReviews(store, { gameId, status: status === "all" ? null : status })));
        }),
      ),
    // An approval writes the game's site-bound approvals file and requeues the target only when no run process is live.
    decideReview: (body) =>
      runPromise(
        Effect.gen(function* () {
          const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body.raw, { useDefaultGame: false }));
          if (paths.game && paths.game.gameId !== body.gameId) {
            return yield* new DashboardRequestError({ message: "The selected game does not match its resolved configuration", status: 409 });
          }
          return yield* withStore(paths.stateDir, (store) =>
            fromPromise(() =>
              decideEvidenceReview(store, {
                gameId: body.gameId,
                id: body.id,
                decision: body.decision,
                note: body.note,
                revision: body.revision,
                decidedBy: body.decidedBy,
                approvalsPath: steeringApprovalsPath(paths.game, packageRoot),
                requeueAllowed: !processController.hasActiveProcess(paths.stateDir).active,
              })));
        }),
      ),
  }));
  if (evidenceReviews) return evidenceReviews;

  return json({ error: "not found" }, { status: 404 });
});


const harnessControlDeps: HarnessControlDeps = {
    openStore: (body) =>
      runSync(
        Effect.gen(function* () {
          const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: false }));
          if (paths.game?.gameId !== body.gameId) return yield* refuse("The selected game does not match its resolved configuration");
          return yield* fromSync(() => openState(paths.stateDir));
        }),
      ),
    processActive: (stateDir) => processController.hasActiveProcess(stateDir).active,
    observeUpstreamDrift: (harness) => {
      const paths = gameContext.resolveDashboardGame({ gameId: harness.identity.game_id }, { useDefaultGame: false });
      const { remote, branch } = parseBaseRef(paths.game?.baseRef ?? "origin/master");
      return observeUpstreamDrift({ repoRoot: harness.source.worktree, upstreamRef: `${remote}/${branch}`, acceptedUpstream: harness.source.upstream_revision });
    },
    initializeRun: (body) =>
      runPromise(
        Effect.gen(function* () {
          const paths = yield* fromSync(() => gameContext.resolveDashboardGame(body, { useDefaultGame: false }));
          // Reconcile a CLI completion whose HTTP response or ownership attachment was interrupted.
          const prepared = yield* withStore(paths.stateDir, (store) =>
            Effect.gen(function* () {
              const harness = yield* fromSync(() => getHarnessState(store.db, String(body.gameId)));
              if (!harness) return yield* refuse("Initial Sync is required");
              const existing = store.db.query("SELECT subject_id FROM game_events WHERE game_id = ? AND event_type = 'run.drafted' AND causation_id = ? ORDER BY sequence DESC LIMIT 1").get(String(body.gameId), String(body.commandId)) as { subject_id: string } | null;
              if (!existing) return { worktree: harness.source.worktree, runId: null };
              const run = yield* fromSync(() => getRun(store, existing.subject_id));
              if (run?.status === "ready") return { worktree: harness.source.worktree, runId: run.id };
              return yield* refuse("Run initialization was interrupted; recover its existing run before retrying");
            }));
          if (prepared.runId !== null) return prepared.runId;
          const init = yield* fromSync(() => initRunCommand(paths, body, serverJobPath, prepared.worktree));
          init.command.push("--command-id", String(body.commandId));
          const result = yield* fromPromise(() => commandRunner.runCli(init.command));
          if (result.exitCode !== 0) return yield* refuse(`Run initialization failed: ${commandRunner.outputTail(result.stderr || result.stdout, 800)}`);
          const parsed = yield* fromSync(() => savePoints.parseCliJsonOutput(result.stdout));
          const runId = String((parsed.run as JsonObject | undefined)?.id || "");
          if (!runId) return yield* refuse("Run initialization returned no run identity");
          return runId;
        }),
      ),
    startRun: processControlRuntime.startManagedProcess,
    resumeRun,
  };
let harnessReconcileTimer: ReturnType<typeof setInterval> | undefined;
let harnessReconcileInFlight = false;

export function reconcileDesiredHarnesses(): Promise<void> {
  if (harnessReconcileInFlight) return Promise.resolve();
  harnessReconcileInFlight = true;
  return runPromise(
    Effect.gen(function* () {
      for (const game of yield* fromSync(() => gameContext.availableGames())) {
        const response = yield* fromPromise(() => reconcileDesiredHarnessRun({ gameId: game.id }, harnessControlDeps));
        if (!response.ok) uiLog("stderr", `Harness reconciliation for ${game.id}: ${yield* fromPromise(() => response.text())}`);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => { harnessReconcileInFlight = false; }))),
  );
}

function staticResponse(pathname: string): Response {
  const appRoot = existsSync(resolve(builtStaticRoot, "index.html")) ? builtStaticRoot : staticRoot;
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const path = resolve(appRoot, file);
  if (!path.startsWith(appRoot)) return text("Not found", { status: 404 });
  if (!existsSync(path)) {
    const fallback = resolve(appRoot, "index.html");
    if (existsSync(fallback)) return staticFile(fallback);
    return text("Not found", { status: 404 });
  }
  return staticFile(path);
}

/** The one runner of the HTTP edge: any failure of a request is a 500 with its message. */
export function fetchServer(req: Request): Promise<Response> {
  return runPromise(
    Effect.gen(function* () {
      const url = new URL(req.url);
      const kernel = yield* fromPromise(() => handleKernelReadRoute(req, url, { kernelReadApiResponse: kernelRuntime.readApiResponse }));
      if (kernel) return kernel;
      if (url.pathname.startsWith("/api/")) return yield* handleApi(req, url);
      return staticResponse(url.pathname);
    }).pipe(Effect.catchCause((cause) => Effect.succeed(json({ error: errorText(reason(cause)) }, { status: 500 })))),
  );
}

export function serveServer(): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({
    port,
    fetch: fetchServer,
  });
  if (!harnessReconcileTimer) {
    harnessReconcileTimer = setInterval(() => { void reconcileDesiredHarnesses().catch((error) => uiLog("stderr", String(error))); }, 2500);
    harnessReconcileTimer.unref();
    void reconcileDesiredHarnesses().catch((error) => uiLog("stderr", String(error)));
  }
  console.log(`decomp-orchestrator UI listening on http://localhost:${port}${hotReloadEnabled ? " (hot reload enabled)" : ""}`);
  return server;
}

if (import.meta.main) {
  await reconcileSyncStartup();
  serveServer();
}
