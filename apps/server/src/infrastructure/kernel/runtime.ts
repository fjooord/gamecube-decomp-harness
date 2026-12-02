import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Database } from "bun:sqlite";
import {
  meleeKernelDatabasePathFromEnv,
  meleeKernelRuntimeRequiredFromEnv,
  resolveMeleeKernelDatabasePath,
} from "@server/infrastructure/kernel/bridge/database";
import {
  createMeleeKernelRuntimeEffect,
  type createMeleeKernelRuntime,
  type CreateMeleeKernelRuntimeOptions,
  type MeleeKernelRuntime,
} from "@server/infrastructure/kernel/bridge/runtime";
import { toKernelTraceSessionDetail } from "@server/infrastructure/kernel/bridge/read-api";
import { meleeRootContainerId, meleeWorkerContainerId } from "@server/infrastructure/kernel/bridge/session-mapping";
import type { KernelTraceSessionDetail } from "@codecaine-ai/agent-kernel-viewer-core";
import {
  submitMeleeWorkflowTraceEventEffect,
  type MeleeWorkflowTraceStatus,
  type SubmitMeleeWorkflowTraceEventInput,
} from "@server/infrastructure/kernel/bridge/workflow-trace";
import type { GameRuntimeContext } from "@server/core/game-registry";
import { openState } from "@server/core/orchestrator-state";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { persistHarnessKernelTraceEffect } from "@server/core/harness-state/kernel-trace-state.js";
import type { GameEventTraceLinkage } from "@server/core/harness-state/kernel-links.js";
import { Data, Effect, Schema } from "effect"
import { fromPromise, fromSync, Rejected, runPromise, runSync } from "@server/core/shared/run";

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface DashboardKernelWorkflowEventInput {
  kind: SubmitMeleeWorkflowTraceEventInput["kind"];
  operation: string;
  status?: MeleeWorkflowTraceStatus | undefined;
  sessionId?: string | null | undefined;
  runId?: string | null | undefined;
  prId?: string | null | undefined;
  detail?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  correlationId?: string | undefined;
  gameEventId?: string | undefined;
  causedByEventId?: string | null | undefined;
}

export const DashboardKernelWorkerTraceInput = Schema.Struct({
  claimId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  sessionId: Schema.mutableKey(Schema.String)
})
export type DashboardKernelWorkerTraceInput = typeof DashboardKernelWorkerTraceInput.Type

export interface DashboardKernelRuntimeService {
  closeForTests: () => Promise<void>;
  databasePath: () => string | null;
  databaseUrl: () => string | null;
  enabled: () => Promise<boolean>;
  kernelRuntimeRequired: boolean;
  gameId: (paths: GameRuntimeContext) => string;
  readApiResponse: (req: Request) => Promise<Response>;
  runtime: () => Promise<MeleeKernelRuntime | null>;
  sessionId: (paths: GameRuntimeContext, input: Pick<DashboardKernelWorkflowEventInput, "sessionId" | "runId">) => string;
  status: () => Promise<JsonObject>;
  submitWorkflowEvent: (paths: GameRuntimeContext, input: DashboardKernelWorkflowEventInput) => Promise<JsonObject | null>;
  workerTrace: (input: DashboardKernelWorkerTraceInput) => Promise<KernelTraceSessionDetail | null>;
}

export interface DashboardKernelRuntimeServiceDeps {
  activeHarnessId?: (stateDir: string, gameId: string) => string | null;
  env: Record<string, string | undefined>;
  json: JsonResponder;
  latestRunId: (stateDir: string) => string;
  packageRoot: string;
  port: number;
  stateDir?: string;
  createKernelRuntime?: typeof createMeleeKernelRuntime;
  persistHarnessKernelTraceLinkage?: (
    stateDir: string,
    gameId: string,
    harnessId: string,
    trace: HarnessKernelTraceLinkageAttachment,
  ) => Promise<void> | void;

}

export const HarnessKernelTraceLinkageAttachment = Schema.Struct({
  activeContainerId: Schema.mutableKey(Schema.String),
  appSessionId: Schema.mutableKey(Schema.String),
  rootContainerId: Schema.mutableKey(Schema.String),
  traceUrl: Schema.mutableKey(Schema.String),
  gameEventId: Schema.mutableKey(Schema.String),
  kernelEventId: Schema.mutableKey(Schema.String),
  correlationId: Schema.mutableKey(Schema.String),
  causedByEventId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  linkedAt: Schema.mutableKey(Schema.String)
})
export type HarnessKernelTraceLinkageAttachment = typeof HarnessKernelTraceLinkageAttachment.Type

/** The kernel trace event was written, but the harness cursor that points at it was not. */
export class KernelTraceCursorPersistenceError extends Data.TaggedError("KernelTraceCursorPersistenceError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** A workflow trace event does not match the game events it claims to follow. */
export class KernelTraceLinkageError extends Data.TaggedError("KernelTraceLinkageError")<{
  readonly message: string;
}> {}

/** The kernel runtime is required and is not available. */
export class KernelRuntimeUnavailableError extends Data.TaggedError("KernelRuntimeUnavailableError")<{
  readonly message: string;
}> {}

/** The message of a failure, a Rejected read as what it holds. */
function errorText(failure: unknown): string {
  const error = failure instanceof Rejected ? failure.cause : failure;
  return error instanceof Error ? error.message : String(error);
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function requiredText(value: unknown, label: string): Effect.Effect<string, KernelTraceLinkageError> {
  const normalized = stringValue(value).trim();
  return normalized
    ? Effect.succeed(normalized)
    : Effect.fail(new KernelTraceLinkageError({ message: `${label} must be a nonblank string` }));
}

function redactedUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.username) parsed.username = "***";
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return value.replace(/\/\/([^/@]+)@/, "//***@");
  }
}

const linkageError = (message: string) => Effect.fail(new KernelTraceLinkageError({ message }));

const gameScopedWorkflowTraceLinkage = Effect.fn("gameScopedWorkflowTraceLinkage")(function* (
  db: Database,
  gameId: string,
  input: DashboardKernelWorkflowEventInput,
) {
  const normalizedGameId = yield* requiredText(gameId, "gameId");
  const gameEventId = yield* requiredText(input.gameEventId, "gameEventId");
  const correlationId = yield* requiredText(input.correlationId, "correlationId");
  if (input.causedByEventId === undefined) {
    return yield* linkageError("causedByEventId must be explicit (use null for command causation)");
  }
  const gameEvent = (yield* fromSync(() =>
    db
      .query(
        `SELECT event_id, correlation_id, causation_id
       FROM game_events
       WHERE game_id = ? AND event_id = ?`,
      )
      .get(normalizedGameId, gameEventId),
  )) as {
    event_id: string;
    correlation_id: string;
    causation_id: string;
  } | null;
  if (!gameEvent) {
    return yield* linkageError(`Game event ${gameEventId} was not found in game ${normalizedGameId}`);
  }
  const persistedCause = (yield* fromSync(() =>
    db
      .query("SELECT event_id, game_id FROM game_events WHERE event_id = ?")
      .get(gameEvent.causation_id),
  )) as {
    event_id: string;
    game_id: string;
  } | null;
  if (persistedCause && persistedCause.game_id !== normalizedGameId) {
    return yield* linkageError(`Game event ${gameEventId} has cross-game causation ${persistedCause.event_id}`);
  }
  const resolved: GameEventTraceLinkage = {
    correlationId: yield* requiredText(gameEvent.correlation_id, "persisted correlation_id"),
    gameEventId: gameEvent.event_id,
    causedByEventId: persistedCause?.event_id ?? null,
  };
  if (correlationId !== resolved.correlationId) {
    return yield* linkageError(`Workflow trace correlation ${correlationId} does not match game event ${gameEventId}`);
  }
  if (input.causedByEventId !== resolved.causedByEventId) {
    return yield* linkageError(`Workflow trace causedByEventId does not match persisted causation for ${gameEventId}`);
  }
  return resolved;
});

/** Open the orchestrator state of `stateDir` for `use`, and close it after. */
const withStateDb = <A, E>(stateDir: string, use: (db: Database) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    fromSync(() => openState(stateDir)),
    (store) => use(store.db),
    (store) => fromSync(() => store.db.close()).pipe(Effect.orDie),
  );

export const resolveWorkflowTraceLinkageEffect = (
  stateDir: string,
  gameId: string,
  input: DashboardKernelWorkflowEventInput,
) => withStateDb(stateDir, (db) => gameScopedWorkflowTraceLinkage(db, gameId, input));

export function resolveWorkflowTraceLinkage(
  stateDir: string,
  gameId: string,
  input: DashboardKernelWorkflowEventInput,
): GameEventTraceLinkage {
  return runSync(resolveWorkflowTraceLinkageEffect(stateDir, gameId, input));
}

export const persistHarnessKernelTraceLinkageEffect = (
  stateDir: string,
  gameId: string,
  harnessId: string,
  trace: HarnessKernelTraceLinkageAttachment,
) =>
  withStateDb(stateDir, (db) =>
    Effect.gen(function* () {
      const harness = yield* getHarnessStateEffect(db, gameId);
      if (!harness || harness.identity.harness_id !== harnessId) {
        return yield* linkageError(`Harness ${harnessId} does not belong to ${gameId}`);
      }
      const linkage = yield* gameScopedWorkflowTraceLinkage(db, gameId, {
        kind: "session",
        operation: "persist-kernel-trace-linkage",
        gameEventId: trace.gameEventId,
        correlationId: trace.correlationId,
        causedByEventId: trace.causedByEventId,
      });
      const kernelTrace = {
        app_session_id: yield* requiredText(trace.appSessionId, "appSessionId"),
        root_container_id: yield* requiredText(trace.rootContainerId, "rootContainerId"),
        active_container_id: yield* requiredText(trace.activeContainerId, "activeContainerId"),
        trace_url: yield* requiredText(trace.traceUrl, "traceUrl"),
        last_linkage_cursor: {
          game_event_id: linkage.gameEventId,
          kernel_event_id: yield* requiredText(trace.kernelEventId, "kernelEventId"),
          correlation_id: linkage.correlationId,
          caused_by_event_id: linkage.causedByEventId,
          linked_at: yield* requiredText(trace.linkedAt, "linkedAt"),
        },
      };
      yield* persistHarnessKernelTraceEffect(db, gameId, harnessId, kernelTrace);
    }),
  );

export function persistHarnessKernelTraceLinkage(
  stateDir: string,
  gameId: string,
  harnessId: string,
  trace: HarnessKernelTraceLinkageAttachment,
): void {
  runSync(persistHarnessKernelTraceLinkageEffect(stateDir, gameId, harnessId, trace));
}

export function createDashboardKernelRuntimeService(deps: DashboardKernelRuntimeServiceDeps): DashboardKernelRuntimeService {
  const explicitKernelDatabasePath = meleeKernelDatabasePathFromEnv(deps.env);
  const kernelRuntimeDisabled = /^(1|true|yes)$/i.test(deps.env.ORCH_AGENT_KERNEL_DISABLED ?? deps.env.ORCH_AGENT_KERNEL_DISABLE ?? "");
  const kernelDatabasePath = kernelRuntimeDisabled
    ? null
    : resolveMeleeKernelDatabasePath({
        databasePath: explicitKernelDatabasePath,
        stateDir: deps.stateDir ?? resolve(deps.packageRoot, "games/melee/state"),
        env: deps.env,
      });
  const kernelDatabaseUrl = kernelDatabasePath ? pathToFileURL(kernelDatabasePath).href : null;
  const kernelDatabaseSource = kernelRuntimeDisabled ? "disabled" : (explicitKernelDatabasePath ? "env" : "game-state");
  const kernelRuntimeRequired = meleeKernelRuntimeRequiredFromEnv(deps.env);
  const kernelAppBaseUrl = deps.env.ORCH_AGENT_KERNEL_APP_BASE_URL ?? `http://localhost:${deps.port}`;
  const kernelObserverUrl = deps.env.AGENT_KERNEL_OBSERVER_URL ?? null;
  const createKernelRuntime = (options: CreateMeleeKernelRuntimeOptions) =>
    Effect.gen(function* () {
      const injected = deps.createKernelRuntime;
      if (injected) return yield* fromPromise(() => injected(options));
      return yield* createMeleeKernelRuntimeEffect(options);
    });
  const persistKernelTraceLinkage = (
    stateDir: string,
    gameId: string,
    harnessId: string,
    trace: HarnessKernelTraceLinkageAttachment,
  ) =>
    Effect.gen(function* () {
      const injected = deps.persistHarnessKernelTraceLinkage;
      if (injected) return yield* fromPromise(() => injected(stateDir, gameId, harnessId, trace));
      return yield* persistHarnessKernelTraceLinkageEffect(stateDir, gameId, harnessId, trace);
    });
  let kernelRuntimePromise: Promise<MeleeKernelRuntime | null> | null = null;

  /** The kernel runtime, created once. A failed create is retried on the next call. */
  function runtime(): Promise<MeleeKernelRuntime | null> {
    if (!kernelDatabaseUrl) return Promise.resolve(null);
    if (!kernelRuntimePromise) {
      kernelRuntimePromise = runPromise(
        createKernelRuntime({
          config: {
            workingDir: deps.packageRoot,
            piSessionsDir: resolve(deps.packageRoot, ".pi-sessions"),
            appBaseUrl: kernelAppBaseUrl,
            appTraceUrlTemplate: `${kernelAppBaseUrl}/trace?containerId={containerId}`,
            genericTraceUrlTemplate: kernelObserverUrl ? `${kernelObserverUrl}/containers/{containerId}` : null,
            metadata: {
              processName: "melee-live",
              server: "server",
            },
          },
          database: {
            databasePath: kernelDatabasePath,
            env: deps.env,
          },
        }).pipe(
          Effect.catch((error) => {
            kernelRuntimePromise = null;
            uiLog("stderr", `agent-kernel init failed: ${errorText(error)}`);
            return kernelRuntimeRequired ? Effect.fail(error) : Effect.succeed(null);
          }),
        ),
      );
    }
    return kernelRuntimePromise;
  }

  const currentRuntime = fromPromise(() => runtime());

  function closeForTests(): Promise<void> {
    const runtimePromise = kernelRuntimePromise;
    kernelRuntimePromise = null;
    return runPromise(
      Effect.gen(function* () {
        if (!runtimePromise) return;
        const current = yield* fromPromise(() => runtimePromise).pipe(Effect.orElseSucceed(() => null));
        if (current) yield* fromPromise(() => current.close());
      }),
    );
  }

  const statusEffect = Effect.suspend(() => {
    if (!kernelDatabaseUrl) {
      const unconfigured: JsonObject = {
        configured: false,
        enabled: false,
        required: kernelRuntimeRequired,
        disabled: kernelRuntimeDisabled,
        databasePath: null,
        databaseUrl: null,
        databaseSource: kernelDatabaseSource,
        env: ["ORCH_AGENT_KERNEL_DB_PATH", "AGENT_KERNEL_DB_PATH"],
      };
      return Effect.succeed(unconfigured);
    }

    return currentRuntime.pipe(
      Effect.match({
        onSuccess: (current): JsonObject => ({
          configured: true,
          enabled: current !== null,
          required: kernelRuntimeRequired,
          databasePath: kernelDatabasePath,
          databaseUrl: redactedUrl(kernelDatabaseUrl),
          databaseSource: kernelDatabaseSource,
          kernelId: current?.config.kernelId ?? null,
          piSessionsDir: current?.config.piSessionsDir ?? null,
          readApiPrefix: "/kernel",
          registration: current?.registration
            ? {
                kernelId: current.registration.kernelId,
                lastSeenAt: current.registration.lastSeenAt,
                updatedAt: current.registration.updatedAt,
              }
            : null,
        }),
        onFailure: (error): JsonObject => ({
          configured: true,
          enabled: false,
          required: kernelRuntimeRequired,
          databasePath: kernelDatabasePath,
          databaseUrl: redactedUrl(kernelDatabaseUrl),
          databaseSource: kernelDatabaseSource,
          error: errorText(error),
        }),
      }),
    );
  });

  const status = (): Promise<JsonObject> => runPromise(statusEffect);

  const enabled = (): Promise<boolean> =>
    runPromise(currentRuntime.pipe(Effect.map((current) => current !== null)));

  const readApiResponse = (req: Request): Promise<Response> =>
    runPromise(
      Effect.gen(function* () {
        const current = yield* currentRuntime;
        if (!current) {
          return deps.json(
            {
              error: kernelDatabaseUrl
                ? "Agent Kernel runtime is not available"
                : "Agent Kernel database is disabled",
              status: yield* statusEffect,
            },
            { status: 503 },
          );
        }
        return yield* fromPromise(() => current.readApi.handle(req));
      }),
    );

  const workerTrace = (input: DashboardKernelWorkerTraceInput): Promise<KernelTraceSessionDetail | null> =>
    runPromise(
      Effect.gen(function* () {
        const current = yield* currentRuntime;
        if (!current) return null;
        const containerId = meleeWorkerContainerId({
          claimId: yield* requiredText(input.claimId, "claimId"),
          epochId: yield* requiredText(input.epochId, "epochId"),
          gameId: yield* requiredText(input.gameId, "gameId"),
          runId: yield* requiredText(input.runId, "runId"),
          sessionId: yield* requiredText(input.sessionId, "sessionId"),
        });
        const rows = yield* fromPromise(() => current.readRows(containerId, {}));
        return rows ? toKernelTraceSessionDetail(rows) : null;
      }),
    );

  function gameId(paths: GameRuntimeContext): string {
    return paths.game?.gameId ?? "melee";
  }

  function sessionId(
    paths: GameRuntimeContext,
    input: Pick<DashboardKernelWorkflowEventInput, "sessionId" | "runId">,
  ): string {
    const explicit = stringValue(input.sessionId).trim();
    if (explicit) return explicit;
    try {
      const activeHarness = deps.activeHarnessId?.(paths.stateDir, gameId(paths));
      if (activeHarness) return activeHarness;
    } catch {
      // Fall back to run identity when harness state is unavailable.
    }
    const runId = stringValue(input.runId).trim();
    if (runId) return runId;
    try {
      const latest = deps.latestRunId(paths.stateDir);
      if (latest) return latest;
    } catch {
      // Some bootstrap operations can run before the orchestrator state DB exists.
    }
    return paths.game?.gameId ? `game:${paths.game.gameId}` : "dashboard-session";
  }

  const submitWorkflowEventEffect = (paths: GameRuntimeContext, input: DashboardKernelWorkflowEventInput) =>
    Effect.gen(function* () {
      const current = yield* currentRuntime;
      if (!current) {
        const message = kernelDatabaseUrl
          ? "Agent Kernel runtime is not available"
          : "Agent Kernel database is disabled";
        if (kernelRuntimeRequired) return yield* new KernelRuntimeUnavailableError({ message });
        return null;
      }
      const resolvedGameId = gameId(paths);
      const resolvedSessionId = sessionId(paths, input);
      const linkage = yield* resolveWorkflowTraceLinkageEffect(
        paths.stateDir,
        resolvedGameId,
        input,
      );
      const result = yield* submitMeleeWorkflowTraceEventEffect({
        runtime: current,
        kind: input.kind,
        gameId: resolvedGameId,
        sessionId: resolvedSessionId,
        correlationId: linkage.correlationId,
        gameEventId: linkage.gameEventId,
        causedByEventId: linkage.causedByEventId,
        operation: input.operation,
        status: input.status,
        prId: input.prId,
        workingDir: paths.repoRoot,
        detail: input.detail,
        metadata: {
          ...(input.metadata ?? {}),
          stateDir: paths.stateDir,
          graphDbPath: paths.graphDbPath,
          ...(input.runId ? { runId: input.runId } : {}),
        },
      });
      const rootContainerId = meleeRootContainerId({
        gameId: resolvedGameId,
        sessionId: resolvedSessionId,
      });
      yield* persistKernelTraceLinkage(
        paths.stateDir,
        resolvedGameId,
        resolvedSessionId,
        {
          activeContainerId: result.containerId,
          appSessionId: result.appSessionId,
          rootContainerId,
          traceUrl: `${kernelAppBaseUrl}/trace?gameId=${encodeURIComponent(resolvedGameId)}&traceId=${encodeURIComponent(rootContainerId)}`,
          gameEventId: linkage.gameEventId,
          kernelEventId: result.event.eventId,
          correlationId: linkage.correlationId,
          causedByEventId: linkage.causedByEventId,
          linkedAt: result.event.timestamp,
        },
      ).pipe(
        Effect.mapError((error) => {
          const cause = error instanceof Rejected ? error.cause : error;
          return new KernelTraceCursorPersistenceError({
            message: `Kernel trace event for game event ${linkage.gameEventId} was emitted but cursor persistence failed: ${errorText(cause)}`,
            cause,
          });
        }),
      );
      const submitted: JsonObject = {
        appSessionId: result.appSessionId,
        containerId: result.containerId,
        eventId: result.event.eventId,
        gameEventId: linkage.gameEventId,
      };
      return submitted;
    }).pipe(
      Effect.catch((error) => {
        uiLog(
          "stderr",
          `agent-kernel workflow trace failed (${input.kind}/${input.operation}): ${errorText(error)}`,
        );
        return error instanceof KernelTraceCursorPersistenceError || kernelRuntimeRequired
          ? Effect.fail(error)
          : Effect.succeed(null);
      }),
    );

  const submitWorkflowEvent = (
    paths: GameRuntimeContext,
    input: DashboardKernelWorkflowEventInput,
  ): Promise<JsonObject | null> => runPromise(submitWorkflowEventEffect(paths, input));

  return {
    closeForTests,
    databasePath: () => kernelDatabasePath,
    databaseUrl: () => kernelDatabaseUrl,
    enabled,
    kernelRuntimeRequired,
    gameId,
    readApiResponse,
    runtime,
    sessionId,
    status,
    submitWorkflowEvent,
    workerTrace,
  };
}
