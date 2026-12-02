import {
  ensureKernelObservabilitySchema as ensureAgentKernelObservabilitySchema,
  openKernelDatabase,
  type AgentRun,
  type Container,
  type KernelDatabase,
  type NewAgentRun,
  type NewContainer,
  type NewPiAgentSession,
  type PiAgentSession,
} from "@codecaine-ai/agent-kernel-db";
import * as schema from "@codecaine-ai/agent-kernel-db/schema";
import type { TraceEvent } from "@codecaine-ai/agent-kernel-protocol";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Config, Data, Effect, Option, Schema } from "effect"
import { fromPromise, fromSync, Rejected, runPromise, runSync, withEnv } from "@server/core/shared/run";

// The linked Agent Kernel source owns a second physical Drizzle declaration.
// Keep that type identity contained at this adapter boundary.
const sqliteSchema = schema as any;

const packageRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));

export const DEFAULT_AGENT_KERNEL_DB_PATH = resolve(
  packageRoot,
  "games/melee/state/agent-kernel.sqlite",
);

/** Retained for callers that display the configured database as a URL. */
export const DEFAULT_AGENT_KERNEL_DATABASE_URL = pathToFileURL(
  DEFAULT_AGENT_KERNEL_DB_PATH,
).href;

export const OpenMeleeKernelDatabaseOptions = Schema.Struct({
  databasePath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  stateDir: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.UndefinedOr(Schema.String))))),
  /** Compatibility input. Only file: URLs are accepted. */
  databaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  /** Former Postgres option retained so existing callers still compile. */
  maxConnections: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  /** Former Postgres option retained so existing callers still compile. */
  suppressNotices: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
export type OpenMeleeKernelDatabaseOptions = typeof OpenMeleeKernelDatabaseOptions.Type

export interface MeleeKernelDatabaseHandle {
  db: MeleeKernelDatabase;
  databasePath: string;
  databaseUrl: string | null;
  close: () => Promise<void>;
}

export type MeleeKernelDatabase = KernelDatabase;

function meleeDb(db: unknown): MeleeKernelDatabase {
  return db as MeleeKernelDatabase;
}

function resolveDatabasePath(path: string): string {
  return resolve(path);
}

/** A Postgres or other non-file Agent Kernel database URL. */
export class MeleeKernelDatabaseError extends Data.TaggedError("MeleeKernelDatabaseError")<{
  readonly message: string;
}> {}

type EnvRecord = Record<string, string | undefined>;

/** One optional environment variable, read through Config. */
const optionalEnv = (name: string) => Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));

/** Read Config from `env` when given, else from the process environment of the facade run. */
const fromEnvSource = (env: EnvRecord | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => (env ? effect.pipe(withEnv(env)) : effect);

export const meleeKernelDatabasePathFromEnvEffect = Effect.gen(function* () {
  const configured = (yield* optionalEnv("ORCH_AGENT_KERNEL_DB_PATH")) ?? (yield* optionalEnv("AGENT_KERNEL_DB_PATH"));
  return configured?.trim() ? resolveDatabasePath(configured) : null;
});

export function meleeKernelDatabasePathFromEnv(env?: EnvRecord): string | null {
  return runSync(meleeKernelDatabasePathFromEnvEffect.pipe(fromEnvSource(env)));
}

/** Legacy environment reader retained for source compatibility only. */
export function meleeKernelDatabaseUrlFromEnv(env?: EnvRecord): string | null {
  return runSync(
    Effect.gen(function* () {
      return (yield* optionalEnv("ORCH_AGENT_KERNEL_DATABASE_URL")) ?? (yield* optionalEnv("AGENT_KERNEL_DATABASE_URL")) ?? null;
    }).pipe(fromEnvSource(env)),
  );
}

export const resolveMeleeKernelDatabasePathEffect = Effect.fn("resolveMeleeKernelDatabasePath")(function* (
  options: OpenMeleeKernelDatabaseOptions = {},
) {
  if (options.databasePath?.trim()) {
    return resolveDatabasePath(options.databasePath);
  }

  if (options.databaseUrl?.trim()) {
    if (!options.databaseUrl.startsWith("file:")) {
      return yield* new MeleeKernelDatabaseError({
        message: "Postgres Agent Kernel URLs are no longer supported; set ORCH_AGENT_KERNEL_DB_PATH or databasePath.",
      });
    }
    return resolveDatabasePath(fileURLToPath(options.databaseUrl));
  }

  const envPath = yield* meleeKernelDatabasePathFromEnvEffect.pipe(fromEnvSource(options.env));
  if (envPath) return envPath;
  if (options.stateDir?.trim()) {
    return resolve(options.stateDir, "agent-kernel.sqlite");
  }
  return DEFAULT_AGENT_KERNEL_DB_PATH;
});

export function resolveMeleeKernelDatabasePath(
  options: OpenMeleeKernelDatabaseOptions = {},
): string {
  return runSync(resolveMeleeKernelDatabasePathEffect(options));
}

export const meleeKernelRuntimeRequiredFromEnvEffect = Effect.map(
  optionalEnv("ORCH_AGENT_KERNEL_REQUIRED"),
  (value) => /^(1|true|yes)$/i.test(value ?? ""),
);

export function meleeKernelRuntimeRequiredFromEnv(env?: EnvRecord): boolean {
  return runSync(meleeKernelRuntimeRequiredFromEnvEffect.pipe(fromEnvSource(env)));
}

export const ensureKernelObservabilitySchemaEffect = (db: unknown) =>
  fromPromise(() => ensureAgentKernelObservabilitySchema(meleeDb(db)));

export function ensureKernelObservabilitySchema(db: unknown): Promise<void> {
  return runPromise(ensureKernelObservabilitySchemaEffect(db));
}

export const upsertMeleeContainerEffect = (db: unknown, input: NewContainer): Effect.Effect<Container, Rejected> => {
  const database = meleeDb(db) as any;
  const query = () => database
    .insert(sqliteSchema.containers)
    .values(input)
    .onConflictDoUpdate({
      // Melee keeps stable hierarchical ids. A placeholder row can later be
      // refreshed by the richer runtime container with the same id.
      target: sqliteSchema.containers.id,
      set: {
        kernelId: input.kernelId,
        kind: input.kind,
        appKey: input.appKey,
        label: input.label,
        status: input.status,
        parentContainerId: input.parentContainerId,
        phase: input.phase,
        phaseVocabulary: input.phaseVocabulary,
        workingDir: input.workingDir,
        metadata: input.metadata,
        usageInputTokens: input.usageInputTokens,
        usageOutputTokens: input.usageOutputTokens,
        usageCacheRead: input.usageCacheRead,
        usageCacheWrite: input.usageCacheWrite,
        usageCostEstimate: input.usageCostEstimate,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
      },
    })
    .returning();
  return fromPromise(query).pipe(Effect.map(([row]: unknown[]) => row as Container));
};

export function upsertMeleeContainer(
  db: unknown,
  input: NewContainer,
): Promise<Container> {
  return runPromise(upsertMeleeContainerEffect(db, input));
}

export const insertMeleeTraceEventsBatchEffect = (db: unknown, events: TraceEvent[]): Effect.Effect<number, Rejected> => {
  if (events.length === 0) return Effect.succeed(0);
  const database = meleeDb(db) as any;
  const query = () => database
    .insert(sqliteSchema.traceEvents)
    .values(events.map((event) => ({
      eventId: event.eventId,
      containerId: event.containerId,
      runId: event.runId ?? null,
      piSessionId: event.piSessionUuid ?? null,
      agentId: event.agentId ?? null,
      userId: event.userId ?? null,
      type: event.type,
      source: event.source,
      traceLevel: event.traceLevel,
      eventData: event.eventData,
      spanId: event.spanId ?? null,
      parentEventId: event.parentEventId ?? null,
      timestamp: event.timestamp,
    })))
    .onConflictDoNothing({ target: sqliteSchema.traceEvents.eventId })
    .returning({ eventId: sqliteSchema.traceEvents.eventId });
  return fromPromise(query).pipe(Effect.map((inserted: unknown[]) => inserted.length));
};

export function insertMeleeTraceEventsBatch(
  db: unknown,
  events: TraceEvent[],
): Promise<number> {
  return runPromise(insertMeleeTraceEventsBatchEffect(db, events));
}

export const upsertMeleePiAgentSessionEffect = (db: unknown, data: NewPiAgentSession): Effect.Effect<PiAgentSession, Rejected> => {
  const database = meleeDb(db) as any;
  const query = () => database
    .insert(sqliteSchema.piAgentSessions)
    .values(data)
    .onConflictDoUpdate({
      target: sqliteSchema.piAgentSessions.id,
      set: {
        containerId: data.containerId,
        parentSessionId: data.parentSessionId,
        parentToolUseId: data.parentToolUseId,
        displayLabel: data.displayLabel,
        model: data.model,
        promptHash: data.promptHash,
        status: data.status,
        phase: data.phase,
        usageInputTokens: data.usageInputTokens,
        usageOutputTokens: data.usageOutputTokens,
        endedAt: data.endedAt,
      },
    })
    .returning();
  return fromPromise(query).pipe(Effect.map(([row]: unknown[]) => row as PiAgentSession));
};

export function upsertMeleePiAgentSession(
  db: unknown,
  data: NewPiAgentSession,
): Promise<PiAgentSession> {
  return runPromise(upsertMeleePiAgentSessionEffect(db, data));
}

export const upsertMeleeAgentRunEffect = (db: unknown, data: NewAgentRun): Effect.Effect<AgentRun, Rejected> => {
  const database = meleeDb(db) as any;
  const query = () => database
    .insert(sqliteSchema.agentRuns)
    .values(data)
    .onConflictDoUpdate({
      target: sqliteSchema.agentRuns.id,
      set: {
        piSessionId: data.piSessionId,
        containerId: data.containerId,
        parentRunId: data.parentRunId,
        parentToolUseId: data.parentToolUseId,
        agentName: data.agentName,
        trigger: data.trigger,
        inboundEventId: data.inboundEventId,
        outboundEventId: data.outboundEventId,
        displayLabel: data.displayLabel,
        phase: data.phase,
        status: data.status,
        usageInputTokens: data.usageInputTokens,
        usageOutputTokens: data.usageOutputTokens,
        usageCacheRead: data.usageCacheRead,
        usageCacheWrite: data.usageCacheWrite,
        usageCostEstimate: data.usageCostEstimate,
        startedAt: data.startedAt,
        endedAt: data.endedAt,
      },
    })
    .returning();
  return fromPromise(query).pipe(Effect.map(([row]: unknown[]) => row as AgentRun));
};

export function upsertMeleeAgentRun(
  db: unknown,
  data: NewAgentRun,
): Promise<AgentRun> {
  return runPromise(upsertMeleeAgentRunEffect(db, data));
}

export const openMeleeKernelDatabaseEffect = Effect.fn("openMeleeKernelDatabase")(function* (
  options: OpenMeleeKernelDatabaseOptions = {},
) {
  const databasePath = yield* resolveMeleeKernelDatabasePathEffect(options);
  const handle = yield* fromSync(() => {
    const opened = openKernelDatabase({ path: databasePath });
    opened.db.run("PRAGMA busy_timeout = 30000");
    return opened;
  });
  const handleResult: MeleeKernelDatabaseHandle = {
    db: handle.db,
    databasePath: handle.path,
    databaseUrl: pathToFileURL(handle.path).href,
    close: () => runPromise(fromPromise(() => handle.close())),
  };
  return handleResult;
});

export function openMeleeKernelDatabase(
  options: OpenMeleeKernelDatabaseOptions = {},
): Promise<MeleeKernelDatabaseHandle> {
  return runPromise(openMeleeKernelDatabaseEffect(options));
}
