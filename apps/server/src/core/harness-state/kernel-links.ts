import type { Database } from "bun:sqlite";
import {
  containers as kernelContainers,
  traceEvents as kernelTraceEvents,
} from "@codecaine-ai/agent-kernel-db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Data, Effect, Result, Schema } from "effect"
import { fromPromise, Rejected, runPromise, runSync } from "@server/core/shared/run"
import { fromResultSync } from "./transact.js";

// The linked package resolves its own Drizzle installation. Erase that private
// type identity at this query adapter boundary while retaining its live tables.
const containers = kernelContainers as any;
const traceEvents = kernelTraceEvents as any;

export const GameEventTraceLinkage = Schema.Struct({
  correlationId: Schema.mutableKey(Schema.String),
  gameEventId: Schema.mutableKey(Schema.String),
  causedByEventId: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type GameEventTraceLinkage = typeof GameEventTraceLinkage.Type

export const KernelTraceDeepLinkDto = Schema.Struct({
  app_session_id: Schema.mutableKey(Schema.String),
  container_id: Schema.mutableKey(Schema.String),
  kernel_event_id: Schema.mutableKey(Schema.String),
  href: Schema.mutableKey(Schema.String)
})
export type KernelTraceDeepLinkDto = typeof KernelTraceDeepLinkDto.Type

export const GameEventKernelTraceProjection = Schema.Struct({
  ...KernelTraceDeepLinkDto.fields,
  event_id: Schema.mutableKey(Schema.String)
})
export type GameEventKernelTraceProjection = typeof GameEventKernelTraceProjection.Type

/** Internal E3 linkage shape before it crosses the E2 response boundary. */
export const KernelTraceLinkage = Schema.Struct({
  game_event_id: Schema.mutableKey(Schema.String),
  app_session_id: Schema.mutableKey(Schema.String),
  container_id: Schema.mutableKey(Schema.String),
  kernel_event_id: Schema.mutableKey(Schema.String),
  trace_url: Schema.mutableKey(Schema.String)
})
export type KernelTraceLinkage = typeof KernelTraceLinkage.Type

/** Kernel read-API event fields normalized at the infrastructure boundary. */
export const KernelTraceEventObservation = Schema.Struct({
  app_session_id: Schema.mutableKey(Schema.String),
  container_id: Schema.mutableKey(Schema.String),
  event_data: Schema.mutableKey(Schema.Unknown),
  kernel_event_id: Schema.mutableKey(Schema.String),
  trace_url: Schema.mutableKey(Schema.String)
})
export type KernelTraceEventObservation = typeof KernelTraceEventObservation.Type

export type KernelTraceLinkageIndex = ReadonlyMap<
  string,
  readonly KernelTraceDeepLinkDto[]
>;

export type KernelTraceLinkageReader = (
  gameEventIds: readonly string[],
) => Promise<readonly KernelTraceLinkage[]>;

export const KernelTraceDatabase = Schema.Any
export type KernelTraceDatabase = typeof KernelTraceDatabase.Type

/** A configured kernel trace reader failed; `cause` is the reason. */
export class KernelTraceReadError extends Data.TaggedError("KernelTraceReadError")<{ readonly message: string; readonly cause: unknown }> {}

/** A trace link input is blank, not a UUID, or not a safe relative /workspace/trace link, or its game event is missing. */
export class KernelTraceLinkError extends Data.TaggedError("KernelTraceLinkError")<{ readonly message: string }> {}

const linkError = (message: string) => Result.fail(new KernelTraceLinkError({ message }));

export type EnrichedGameEventReconstruction<
  TReconstruction extends { events: readonly { event_id: string }[] },
> = Omit<TReconstruction, "kernel_traces"> & {
  kernel_traces: GameEventKernelTraceProjection[];
};

function requiredText(value: string, label: string): Result.Result<string, KernelTraceLinkError> {
  const normalized = value.trim();
  return normalized ? Result.succeed(normalized) : linkError(`${label} must be a nonblank string`);
}

function normalizedUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized)
    ? normalized
    : null;
}

/** Reads only kernel app-session UUIDs durably assigned to the requested game. */
export function readGameKernelAppSessionIds(
  db: Database,
  gameId: string,
): string[] {
  return runSync(fromResultSync(() => requiredText(gameId, "gameId").pipe(
    Result.map((requestedGameId) => gameKernelAppSessionIds(db, requestedGameId)),
  )));
}

function gameKernelAppSessionIds(db: Database, requestedGameId: string): string[] {
  const rows = db
    .query(
      `SELECT kernel_trace_json
       FROM historical_cycles
       WHERE game_id = ?
       ORDER BY id`,
    )
    .all(requestedGameId) as Array<{ kernel_trace_json: unknown }>;
  const appSessionIds = new Set<string>();
  const current = db.query("SELECT harness_id FROM harness_state WHERE game_id = ?").get(requestedGameId) as { harness_id: string } | null;
  const currentSessionId = normalizedUuid(current?.harness_id);
  if (currentSessionId) appSessionIds.add(currentSessionId);
  for (const row of rows) {
    let trace: unknown = row.kernel_trace_json;
    if (typeof trace === "string") {
      try {
        trace = JSON.parse(trace);
      } catch {
        continue;
      }
    }
    const appSessionId = normalizedUuid(jsonObject(trace)?.app_session_id);
    if (appSessionId) appSessionIds.add(appSessionId);
  }
  return [...appSessionIds];
}

/** Builds the indexed, game-scoped production trace lookup. */
export function buildGameKernelTraceQuery(
  db: KernelTraceDatabase,
  gameId: string,
  gameEventIds: readonly string[],
  appSessionIds: readonly string[],
) {
  const database = db as any;
  const { requestedGameId, requestedEventIds, requestedAppSessionIds } = runSync(Effect.fromResult(Result.gen(function* () {
    const requestedGameId = yield* requiredText(gameId, "gameId");
    const requestedEventIds: string[] = [];
    for (const eventId of gameEventIds) requestedEventIds.push(yield* requiredText(eventId, "game event id"));
    const requestedAppSessionIds: string[] = [];
    for (const appSessionId of appSessionIds) {
      const normalized = normalizedUuid(appSessionId);
      if (!normalized) return yield* linkError("app_session_id must be a UUID");
      requestedAppSessionIds.push(normalized);
    }
    if (requestedEventIds.length === 0 || requestedAppSessionIds.length === 0) {
      return yield* linkError("Kernel trace query requires event and app-session ids");
    }
    return { requestedGameId, requestedEventIds, requestedAppSessionIds };
  })));

  const metadataAppSessionId = sql<string>`coalesce(
    json_extract(${containers.metadata}, '$.appSessionId'),
    json_extract(${traceEvents.eventData}, '$.appSessionId')
  )`;
  const metadataEventId = sql<string>`json_extract(
    ${traceEvents.eventData}, '$.game_event_id'
  )`;
  const metadataGameId = sql<string>`json_extract(
    ${traceEvents.eventData}, '$.gameId'
  )`;
  const canonicalMetadataGameId = sql<string>`json_extract(
    ${traceEvents.eventData}, '$.game_id'
  )`;
  return database
    .select({
      appSessionId: metadataAppSessionId,
      containerId: traceEvents.containerId,
      eventData: traceEvents.eventData,
      kernelEventId: traceEvents.eventId,
    })
    .from(traceEvents)
    .innerJoin(
      containers,
      eq(traceEvents.containerId, containers.id),
    )
    .where(
      and(
        inArray(metadataAppSessionId, requestedAppSessionIds),
        eq(metadataGameId, requestedGameId),
        inArray(metadataEventId, requestedEventIds),
        or(
          isNull(canonicalMetadataGameId),
          eq(canonicalMetadataGameId, requestedGameId),
        ),
      ),
    )
    .orderBy(traceEvents.timestamp, traceEvents.eventId);
}

/** Keeps optional telemetry optional, but makes configured reader failures explicit. */
export const readKernelTraceLinkagesFromConfiguredReaderEffect = <TReader>(
  databaseUrl: string | null,
  appSessionIds: readonly string[],
  gameEventIds: readonly string[],
  initializeReader: () => Promise<TReader | null>,
  readLinkages: (reader: TReader) => Promise<readonly KernelTraceLinkage[]>,
): Effect.Effect<readonly KernelTraceLinkage[], KernelTraceReadError> => {
  if (appSessionIds.length === 0 || gameEventIds.length === 0) return Effect.succeed([]);
  if (!databaseUrl?.trim()) return Effect.succeed([]);
  return Effect.gen(function* () {
    const reader = yield* fromPromise(initializeReader);
    if (!reader) return yield* new KernelTraceLinkError({ message: "Configured kernel runtime is unavailable" });
    const linkages = yield* fromPromise(() => readLinkages(reader));
    if (!Array.isArray(linkages)) return yield* new KernelTraceLinkError({ message: "Kernel trace reader returned malformed data" });
    return linkages;
  }).pipe(Effect.mapError((error) => {
    const cause = error instanceof Rejected ? error.cause : error;
    return cause instanceof KernelTraceReadError
      ? cause
      : new KernelTraceReadError({ message: "Kernel trace linkage read failed", cause });
  }));
};

export function readKernelTraceLinkagesFromConfiguredReader<TReader>(
  databaseUrl: string | null,
  appSessionIds: readonly string[],
  gameEventIds: readonly string[],
  initializeReader: () => Promise<TReader | null>,
  readLinkages: (reader: TReader) => Promise<readonly KernelTraceLinkage[]>,
): Promise<readonly KernelTraceLinkage[]> {
  return runPromise(readKernelTraceLinkagesFromConfiguredReaderEffect(databaseUrl, appSessionIds, gameEventIds, initializeReader, readLinkages));
}

const UNSAFE_TRACE_HREF = "trace_url must be a safe relative /workspace/trace link";

/** True when up to three rounds of URI decoding never reveal a backslash, a line break or a `..` segment. */
function decodesSafely(href: string): boolean {
  let decoded = href;
  try {
    for (let pass = 0; pass < 3; pass += 1) {
      const next = decodeURIComponent(decoded);
      if (
        next.includes("\\") ||
        /[\r\n]/.test(next) ||
        /(?:^|[/?#&=])\.\.(?:[/?#&=]|$)/.test(next)
      ) {
        return false;
      }
      if (next === decoded) break;
      decoded = next;
    }
    return true;
  } catch {
    // A malformed escape is not a safe link.
    return false;
  }
}

const safeHref = (value: string) => Result.gen(function* () {
  const href = yield* requiredText(value, "trace_url");
  if (
    !href.startsWith("/") ||
    href.startsWith("//") ||
    href.includes("\\") ||
    /[\r\n]/.test(href) ||
    /%(?![0-9a-f]{2})/i.test(href) ||
    !decodesSafely(href)
  ) {
    return yield* linkError(UNSAFE_TRACE_HREF);
  }
  const parsed = yield* Result.try({
    try: () => new URL(href, "http://game-event.invalid"),
    catch: () => new KernelTraceLinkError({ message: UNSAFE_TRACE_HREF }),
  });
  if (
    parsed.origin !== "http://game-event.invalid" ||
    parsed.pathname !== "/workspace/trace" ||
    parsed.username ||
    parsed.password
  ) {
    return yield* linkError(UNSAFE_TRACE_HREF);
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
});

export function safeKernelTraceHref(value: string): string {
  return runSync(Effect.fromResult(safeHref(value)));
}

/** Resolve a durable game event and expose only same-game persisted causation. */
export function resolveGameEventTraceLinkage(
  db: Database,
  gameId: string,
  gameEventId: string,
): GameEventTraceLinkage {
  return runSync(fromResultSync(() => Result.gen(function* () {
    const expectedGameId = yield* requiredText(gameId, "gameId");
    const eventId = yield* requiredText(gameEventId, "gameEventId");
    const row = db
      .query(
        `SELECT event_id, game_id, correlation_id, causation_id
         FROM game_events
         WHERE game_id = ? AND event_id = ?`,
      )
      .get(expectedGameId, eventId) as {
        event_id: string;
        game_id: string;
        correlation_id: string;
        causation_id: string;
      } | null;
    if (!row) return yield* linkError("Game event not found");
    const persistedCause = db
      .query(
        `SELECT event_id
         FROM game_events
         WHERE game_id = ? AND event_id = ?`,
      )
      .get(row.game_id, row.causation_id) as { event_id: string } | null;
    const linkage: GameEventTraceLinkage = {
      correlationId: row.correlation_id,
      gameEventId: row.event_id,
      causedByEventId: persistedCause?.event_id ?? null,
    };
    return linkage;
  })));
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Maps game-scoped kernel observations whose metadata names a requested event. */
export function kernelTraceLinkagesFromObservations(
  observations: readonly KernelTraceEventObservation[],
  gameId: string,
  gameEventIds: readonly string[],
): KernelTraceLinkage[] {
  return runSync(kernelTraceLinkagesFromObservationsEffect(observations, gameId, gameEventIds));
}

export const kernelTraceLinkagesFromObservationsEffect = (
  observations: readonly KernelTraceEventObservation[],
  gameId: string,
  gameEventIds: readonly string[],
): Effect.Effect<KernelTraceLinkage[], KernelTraceLinkError> => Effect.fromResult(Result.gen(function* () {
  const requestedGameId = yield* requiredText(gameId, "gameId");
  const requestedEventIds = new Set<string>();
  for (const eventId of gameEventIds) requestedEventIds.add(yield* requiredText(eventId, "game event id"));
  const linkages: KernelTraceLinkage[] = [];
  for (const observation of observations) {
    const eventData = jsonObject(observation.event_data);
    const metadataGameId = typeof eventData?.gameId === "string"
      ? eventData.gameId.trim()
      : "";
    const canonicalMetadataGameId = typeof eventData?.game_id === "string"
      ? eventData.game_id.trim()
      : eventData && Object.prototype.hasOwnProperty.call(eventData, "game_id")
        ? null
        : undefined;
    if (
      metadataGameId !== requestedGameId ||
      (canonicalMetadataGameId !== undefined && canonicalMetadataGameId !== requestedGameId)
    ) {
      continue;
    }
    const gameEventId = typeof eventData?.game_event_id === "string"
      ? eventData.game_event_id.trim()
      : "";
    if (!gameEventId || !requestedEventIds.has(gameEventId)) continue;
    linkages.push({
      game_event_id: gameEventId,
      app_session_id: yield* requiredText(observation.app_session_id, "app_session_id"),
      container_id: yield* requiredText(observation.container_id, "container_id"),
      kernel_event_id: yield* requiredText(observation.kernel_event_id, "kernel_event_id"),
      trace_url: yield* safeHref(observation.trace_url),
    });
  }
  return linkages;
}));

/** Builds the one-to-many event-to-kernel index used by server projections. */
export function indexKernelTraceLinkages(
  linkages: readonly KernelTraceLinkage[],
): KernelTraceLinkageIndex {
  return runSync(Effect.fromResult(linkageIndex(linkages)));
}

const linkageIndex = (linkages: readonly KernelTraceLinkage[]) => Result.gen(function* () {
  const indexed = new Map<string, KernelTraceDeepLinkDto[]>();
  for (const linkage of linkages) {
    const gameEventId = yield* requiredText(
      linkage.game_event_id,
      "game_event_id",
    );
    const links = indexed.get(gameEventId) ?? [];
    links.push({
      app_session_id: yield* requiredText(linkage.app_session_id, "app_session_id"),
      container_id: yield* requiredText(linkage.container_id, "container_id"),
      kernel_event_id: yield* requiredText(linkage.kernel_event_id, "kernel_event_id"),
      href: yield* safeHref(linkage.trace_url),
    });
    indexed.set(gameEventId, links);
  }
  const index: KernelTraceLinkageIndex = indexed;
  return index;
});

/** Adds the flattened E2 kernel_traces projection without changing lifecycle events. */
export function enrichGameEventReconstruction<
  TReconstruction extends { events: readonly { event_id: string }[] },
>(
  reconstruction: TReconstruction,
  linkages: KernelTraceLinkageIndex,
): EnrichedGameEventReconstruction<TReconstruction> {
  const kernelTraces = reconstruction.events.flatMap((event) =>
    (linkages.get(event.event_id) ?? []).map((linkage) => ({
      event_id: event.event_id,
      ...linkage,
    })),
  );
  const { kernel_traces: _previousKernelTraces, ...base } = reconstruction as TReconstruction & {
    kernel_traces?: unknown;
  };
  return {
    ...base,
    kernel_traces: kernelTraces,
  } as EnrichedGameEventReconstruction<TReconstruction>;
}

/** Reads optional telemetry through an injected port, then applies the E2 projection. */
export const enrichGameEventReconstructionFromKernelReaderEffect = <
  TReconstruction extends { events: readonly { event_id: string }[] },
>(
  reconstruction: TReconstruction,
  readLinkages: KernelTraceLinkageReader,
): Effect.Effect<EnrichedGameEventReconstruction<TReconstruction>, KernelTraceLinkError | Rejected> => Effect.gen(function* () {
  const gameEventIds = reconstruction.events.map((event) => event.event_id);
  const linkages = gameEventIds.length > 0
    ? yield* fromPromise(() => readLinkages(gameEventIds))
    : [];
  return enrichGameEventReconstruction(
    reconstruction,
    yield* Effect.fromResult(linkageIndex(linkages)),
  );
});

export function enrichGameEventReconstructionFromKernelReader<
  TReconstruction extends { events: readonly { event_id: string }[] },
>(
  reconstruction: TReconstruction,
  readLinkages: KernelTraceLinkageReader,
): Promise<EnrichedGameEventReconstruction<TReconstruction>> {
  return runPromise(enrichGameEventReconstructionFromKernelReaderEffect(reconstruction, readLinkages));
}
