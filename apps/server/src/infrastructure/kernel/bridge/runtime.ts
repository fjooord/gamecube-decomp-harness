import {
  type Container,
  type KernelTraceReadRows,
  type NewContainer,
} from "@codecaine-ai/agent-kernel-db";
import * as schema from "@codecaine-ai/agent-kernel-db/schema";
import { createKernelTraceReadApi } from "@codecaine-ai/agent-kernel/read-api";
import type { TraceEvent } from "@codecaine-ai/agent-kernel-protocol";
import { and, desc, eq, isNull, like, or, sql } from "drizzle-orm";
import { Config, Effect, Option } from "effect";
import { fromPromise, Rejected, runPromise, withEnv } from "@server/core/shared/run";

// The linked Core checkout owns a second physical Drizzle installation. Keep
// that type identity contained at the exported SQLite schema boundary.
const sqliteSchema = schema as any;

import {
  createMeleeKernelBridgeConfig,
  MELEE_KERNEL_ID,
  type CreateMeleeKernelBridgeConfigInput,
  type MeleeKernelBridgeConfig,
} from "./config.js";
import {
  ensureKernelObservabilitySchemaEffect,
  insertMeleeTraceEventsBatch,
  upsertMeleeContainer,
  meleeKernelRuntimeRequiredFromEnvEffect,
  openMeleeKernelDatabaseEffect,
  resolveMeleeKernelDatabasePathEffect,
  type MeleeKernelDatabaseHandle,
  type OpenMeleeKernelDatabaseOptions,
} from "./database.js";
import type { MeleeKernelSpawnContext } from "./kernel.js";
import {
  createDbKernelTraceRowsReader,
  createMeleeKernelTraceReadService,
  getMeleeKernelTraceReadRowsEffect,
  traceReadOptions,
  type KernelTraceRowsLister,
  type KernelTraceRowsReader,
  type KernelTraceIdentityResolver,
} from "./read-api.js";
import {
  upsertMeleeKernelRegistrationEffect,
  type KernelRegistration,
  type KernelRegistrationUpsertPort,
} from "./registration.js";
import {
  createMeleeTraceWriter,
  type MeleeTraceWriter,
} from "./trace-writer.js";

export type ContainerUpsertPort = (
  db: unknown,
  data: NewContainer,
) => Promise<Container | NewContainer>;

export type TraceEventsInsertPort = (
  db: unknown,
  events: TraceEvent[],
) => Promise<number>;

export interface MeleeKernelRuntime {
  config: MeleeKernelBridgeConfig;
  databasePath: string | null;
  databaseUrl: string | null;
  db: unknown;
  registration: KernelRegistration | null;
  readApi: { handle(request: Request): Promise<Response> };
  readRows: KernelTraceRowsReader;
  traceWriter: MeleeTraceWriter;
  upsertSpawnContainers: (context: MeleeKernelSpawnContext) => Promise<void>;
  close: () => Promise<void>;
}

export interface CreateMeleeKernelRuntimeOptions {
  config?: CreateMeleeKernelBridgeConfigInput | MeleeKernelBridgeConfig;
  database?: OpenMeleeKernelDatabaseOptions;
  db?: unknown;
  closeDatabase?: () => Promise<void>;
  ensureSchema?: boolean;
  ensureSchemaWith?: (db: unknown) => Promise<void>;
  register?: boolean;
  upsertRegistration?: KernelRegistrationUpsertPort;
  upsertContainer?: ContainerUpsertPort;
  insertTraceEvents?: TraceEventsInsertPort;
  readRows?: KernelTraceRowsReader;
  listRows?: KernelTraceRowsLister;
  resolveIdentity?: KernelTraceIdentityResolver;
}

export interface GetDefaultMeleeKernelRuntimeOptions
  extends Omit<CreateMeleeKernelRuntimeOptions, "database"> {
  database?: OpenMeleeKernelDatabaseOptions & {
    env?: Record<string, string | undefined>;
  };
}

function metadataString(metadata: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function dedupeContainers(containers: NewContainer[]): NewContainer[] {
  const byId = new Map<string, NewContainer>();
  for (const container of containers) byId.set(container.id, container);
  return [...byId.values()];
}

export interface UpsertMeleeSpawnContextContainersInput {
  context: MeleeKernelSpawnContext;
  db: unknown;
  upsert?: ContainerUpsertPort;
}

export const upsertMeleeSpawnContextContainersEffect = Effect.fn("upsertMeleeSpawnContextContainers")(function* ({
  context,
  db,
  upsert = upsertMeleeContainer,
}: UpsertMeleeSpawnContextContainersInput) {
  const lineage = dedupeContainers(context.containerLineage ?? []);
  if (lineage.length === 0 && context.containerId) {
    const createdAt = new Date().toISOString();
    lineage.push({
      id: context.containerId,
      kernelId: MELEE_KERNEL_ID,
      kind: context.phase ?? "session",
      appKey: [context.containerId],
      parentContainerId: null,
      label: context.containerId,
      status: "running",
      workingDir: context.workingDir ?? null,
      phase: context.phase ?? null,
      phaseVocabulary: [],
      metadata: {
        appSessionId: context.appSessionId,
        ...(context.metadata ?? {}),
      },
      createdAt,
      startedAt: createdAt,
    });
  }

  for (const container of lineage) {
    yield* fromPromise(() =>
      upsert(db, {
        ...container,
        workingDir: container.workingDir ?? context.workingDir ?? null,
      }),
    );
  }
});

export function upsertMeleeSpawnContextContainers(input: UpsertMeleeSpawnContextContainersInput): Promise<void> {
  return runPromise(upsertMeleeSpawnContextContainersEffect(input));
}

type ContainerIdentityRow = { id?: string } | undefined;

/** The first container row (id only) that matches `where`. */
const firstContainerId = (db: unknown, where: unknown) =>
  fromPromise(
    (): Promise<ContainerIdentityRow[]> =>
      (db as any)
        .select({ id: sqliteSchema.containers.id, metadata: sqliteSchema.containers.metadata })
        .from(sqliteSchema.containers)
        .where(where)
        .limit(1),
  ).pipe(Effect.map(([row]) => row?.id));

export const resolveMeleeKernelTraceIdentityEffect = Effect.fn("resolveMeleeKernelTraceIdentity")(function* (
  db: unknown,
  id: string,
) {
  const direct = yield* firstContainerId(db, eq(sqliteSchema.containers.id, id));
  if (direct) {
    return direct;
  }

  const metadataIdentity = or(
    sql`json_extract(${sqliteSchema.containers.metadata}, '$.appSessionId') = ${id}`,
    sql`json_extract(${sqliteSchema.containers.metadata}, '$.appSessionSlug') = ${id}`,
    sql`json_extract(${sqliteSchema.containers.metadata}, '$.sessionId') = ${id}`,
  );

  const rootByMetadata = yield* firstContainerId(
    db,
    and(isNull(sqliteSchema.containers.parentContainerId), metadataIdentity),
  );
  if (rootByMetadata) {
    return rootByMetadata;
  }

  const byMetadata = yield* firstContainerId(db, metadataIdentity);
  return byMetadata ?? id;
});

export function resolveMeleeKernelTraceIdentity(db: unknown, id: string): Promise<string> {
  return runPromise(resolveMeleeKernelTraceIdentityEffect(db, id));
}

export function createDbMeleeKernelTraceRowsLister(
  db: unknown,
  _config: MeleeKernelBridgeConfig,
): KernelTraceRowsLister {
  // The read service awaits the lister's Promise.
  return (query) =>
    runPromise(
      Effect.gen(function* () {
        const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
        const roots = yield* fromPromise(
          (): Promise<Array<{ id: string; metadata: Record<string, unknown> }>> =>
            (db as any)
              .select({ id: sqliteSchema.containers.id, metadata: sqliteSchema.containers.metadata })
              .from(sqliteSchema.containers)
              .where(
                and(
                  isNull(sqliteSchema.containers.parentContainerId),
                  like(sqliteSchema.containers.id, "melee:%:session"),
                  sql`json_extract(${sqliteSchema.containers.metadata}, '$.gameId') IS NOT NULL`,
                ),
              )
              .orderBy(desc(sqliteSchema.containers.endedAt), desc(sqliteSchema.containers.createdAt))
              .limit(limit),
        );

        const rows: KernelTraceReadRows[] = [];
        for (const root of roots) {
          const readRows = yield* getMeleeKernelTraceReadRowsEffect(db, root.id, traceReadOptions(query));
          if (readRows) rows.push(readRows);
        }

        return rows;
      }),
    );
}

export const createMeleeKernelRuntimeEffect = Effect.fn("createMeleeKernelRuntime")(function* (
  options: CreateMeleeKernelRuntimeOptions = {},
) {
  const config = createMeleeKernelBridgeConfig(options.config);
  const handle: Pick<MeleeKernelDatabaseHandle, "databaseUrl" | "close"> & {
    db: unknown;
    databasePath: string | null;
  } = options.db
    ? {
        db: options.db,
        databasePath: options.database?.databasePath ?? null,
        databaseUrl: options.database?.databaseUrl ?? null,
        close: options.closeDatabase ?? (() => Promise.resolve()),
      }
    : yield* openMeleeKernelDatabaseEffect(options.database);
  const db = handle.db;

  if (options.ensureSchema !== false) {
    const ensureSchemaWith = options.ensureSchemaWith;
    yield* ensureSchemaWith ? fromPromise(() => ensureSchemaWith(db)) : ensureKernelObservabilitySchemaEffect(db);
  }

  const registration =
    options.register === false
      ? null
      : yield* upsertMeleeKernelRegistrationEffect({
          db,
          config,
          ...(options.upsertRegistration ? { upsert: options.upsertRegistration } : {}),
        });
  const insertTraceEvents = options.insertTraceEvents ?? insertMeleeTraceEventsBatch;
  const traceWriter = createMeleeTraceWriter({
    insertBatch: (events) => insertTraceEvents(db, events),
  });
  const readRows = options.readRows ?? createDbKernelTraceRowsReader({ db });
  const listRows = options.listRows ?? createDbMeleeKernelTraceRowsLister(db, config);
  const resolveIdentity =
    options.resolveIdentity ?? ((id) => resolveMeleeKernelTraceIdentity(db, id));
  const readService = createMeleeKernelTraceReadService({
    readRows,
    listRows,
    resolveIdentity,
  });
  const readApi = createKernelTraceReadApi(readService);
  const upsertContainer = options.upsertContainer ?? upsertMeleeContainer;

  const runtime: MeleeKernelRuntime = {
    config,
    databasePath: handle.databasePath,
    databaseUrl: handle.databaseUrl,
    db,
    registration,
    readApi,
    readRows,
    traceWriter,
    upsertSpawnContainers: (context) =>
      upsertMeleeSpawnContextContainers({ context, db, upsert: upsertContainer }),
    close: () => handle.close(),
  };
  return runtime;
});

export function createMeleeKernelRuntime(
  options: CreateMeleeKernelRuntimeOptions = {},
): Promise<MeleeKernelRuntime> {
  return runPromise(createMeleeKernelRuntimeEffect(options));
}

let defaultRuntimePromise: Promise<MeleeKernelRuntime | null> | null = null;
let defaultRuntimeWarningShown = false;

/** The message of a failure, a Rejected read as what it holds. */
const errorText = (failure: unknown) => {
  const error = failure instanceof Rejected ? failure.cause : failure;
  return error instanceof Error ? error.message : String(error);
};

/** One retry after a short jittered pause for transient SQLite lock errors. */
const createDefaultMeleeKernelRuntimeWithRetry = (options: GetDefaultMeleeKernelRuntimeOptions) =>
  createMeleeKernelRuntimeEffect(options).pipe(
    Effect.catch((error) => {
      const delayMs = Math.round(1000 + Math.random() * 1000);
      return Effect.logWarning(
        `Agent Kernel runtime init failed (${errorText(error)}); retrying once in ${delayMs}ms`,
      ).pipe(
        Effect.andThen(Effect.sleep(delayMs)),
        Effect.andThen(createMeleeKernelRuntimeEffect(options)),
      );
    }),
  );

const optionalEnv = (name: string) => Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));

export function getDefaultMeleeKernelRuntime(
  options: GetDefaultMeleeKernelRuntimeOptions = {},
): Promise<MeleeKernelRuntime | null> {
  if (options.db) return createMeleeKernelRuntime(options);

  const env = options.database?.env;
  const fromEnvSource = <A, E, R>(effect: Effect.Effect<A, E, R>) => (env ? effect.pipe(withEnv(env)) : effect);
  const settings = Effect.gen(function* () {
    const disabled =
      (yield* optionalEnv("ORCH_AGENT_KERNEL_DISABLED")) ?? (yield* optionalEnv("ORCH_AGENT_KERNEL_DISABLE")) ?? "";
    if (/^(1|true|yes)$/i.test(disabled)) return null;
    return {
      databasePath: yield* resolveMeleeKernelDatabasePathEffect({ ...options.database }),
      required: yield* meleeKernelRuntimeRequiredFromEnvEffect,
    };
  });

  return runPromise(settings.pipe(fromEnvSource)).then((resolved) => {
    if (!resolved) return null;
    if (!defaultRuntimePromise) {
      defaultRuntimePromise = runPromise(
        createDefaultMeleeKernelRuntimeWithRetry({
          ...options,
          database: { ...options.database, databasePath: resolved.databasePath },
        }).pipe(
          fromEnvSource,
          Effect.catch((error) => {
            defaultRuntimePromise = null;
            if (resolved.required) return Effect.fail(error);
            if (defaultRuntimeWarningShown) return Effect.succeed(null);
            defaultRuntimeWarningShown = true;
            return Effect.logWarning(
              `Agent Kernel runtime disabled after DB initialization failed: ${errorText(error)}`,
            ).pipe(Effect.as(null));
          }),
        ),
      );
    }
    return defaultRuntimePromise;
  });
}

export function resetDefaultMeleeKernelRuntimeForTests(): void {
  defaultRuntimePromise = null;
  defaultRuntimeWarningShown = false;
}

export function closeDefaultMeleeKernelRuntime(): Promise<void> {
  const runtimePromise = defaultRuntimePromise;
  defaultRuntimePromise = null;
  defaultRuntimeWarningShown = false;
  return runPromise(
    Effect.gen(function* () {
      const runtime = runtimePromise
        ? yield* fromPromise(() => runtimePromise).pipe(Effect.orElseSucceed(() => null))
        : null;
      if (!runtime) return;
      yield* runtime.traceWriter.flushEffect().pipe(Effect.ensuring(fromPromise(() => runtime.close()).pipe(Effect.orDie)));
    }),
  );
}
