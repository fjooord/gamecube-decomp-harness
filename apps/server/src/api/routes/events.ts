import type { DashboardGameContextService } from "@server/application/dashboard/game-context";
import {
  DEFAULT_EVENT_QUERY_LIMIT,
  MAX_EVENT_QUERY_LIMIT,
  GameEventQueryValidationError,
  type GameEventCorrelationSummary,
  type GameEventDescendingQueryInput,
  type GameEventDescendingQueryPage,
  type GameEventQueryInput,
  type GameEventQueryPage,
  type GameEventReconstruction,
  type GameEventReconstructionPageOptions,
} from "@server/core/harness-state/event-query";
import { fromPromise, fromSync, runPromise, tryCatch, type Rejected } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import {
  GAME_EVENT_SUBJECT_KINDS,
  type GameEventSubjectKind,
} from "@server/core/harness-state/event-registry";

type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface EventsApiRouteDeps {
  json: JsonResponder;
  gameContext: Pick<DashboardGameContextService, "requestPaths">;
  queryEvents: (
    stateDir: string,
    input: GameEventQueryInput,
  ) => GameEventQueryPage | Promise<GameEventQueryPage>;
  queryEventsDescending: (
    stateDir: string,
    input: GameEventDescendingQueryInput,
  ) => GameEventDescendingQueryPage | Promise<GameEventDescendingQueryPage>;
  listCorrelations: (
    stateDir: string,
    gameId: string,
  ) => GameEventCorrelationSummary[] | Promise<GameEventCorrelationSummary[]>;
  reconstructEvents: (
    stateDir: string,
    gameId: string,
    correlationId: string,
    options: GameEventReconstructionPageOptions,
  ) => GameEventReconstruction | Promise<GameEventReconstruction>;
}

/** A query parameter of a game event read is unsafe or invalid. */
class EventsApiInputError extends Data.TaggedError("EventsApiInputError")<{ readonly message: string }> {}

/** The request names no canonical game context. */
class EventsGameContextError extends Data.TaggedError("EventsGameContextError")<{ readonly message: string }> {}

const inputError = (message: string) => new EventsApiInputError({ message });

const FORBIDDEN_READ_PARAMETER_NAMES = new Set([
  "databasepath",
  "graphdb",
  "graphdbpath",
  "includepayload",
  "path",
  "raw",
  "rawpath",
  "rawpayload",
  "repopath",
  "reporoot",
  "statepath",
  "statedir",
  "usepathoverrides",
]);

function normalizedParameterName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const rejectUnsafeReadParameters = (params: URLSearchParams): Effect.Effect<void, EventsApiInputError> => Effect.gen(function* () {
  for (const name of params.keys()) {
    if (FORBIDDEN_READ_PARAMETER_NAMES.has(normalizedParameterName(name))) {
      return yield* inputError("Game path and raw payload overrides are not supported");
    }
  }
});

const nonblankValue = (raw: string, name: string): Effect.Effect<string, EventsApiInputError> => {
  const value = raw.trim();
  return value ? Effect.succeed(value) : Effect.fail(inputError(`${name} must be a nonblank string`));
};

const nonblankParam = (params: URLSearchParams, name: string): Effect.Effect<string | undefined, EventsApiInputError> => {
  const raw = params.get(name);
  return raw === null ? Effect.succeed(undefined) : nonblankValue(raw, name);
};

const integerParam = (
  params: URLSearchParams,
  name: string,
  options: { defaultValue?: number; maximum?: number; minimum: number },
): Effect.Effect<number | undefined, EventsApiInputError> => Effect.gen(function* () {
  const raw = params.get(name);
  if (raw === null) return options.defaultValue;
  const maximum = options.maximum ?? Number.MAX_SAFE_INTEGER;
  if (!/^\d+$/.test(raw)) {
    return yield* inputError(
      `${name} must be an integer between ${options.minimum} and ${maximum}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < options.minimum || value > maximum) {
    return yield* inputError(
      `${name} must be an integer between ${options.minimum} and ${maximum}`,
    );
  }
  return value;
});

function registeredSubjectKind(value: string): value is GameEventSubjectKind {
  return GAME_EVENT_SUBJECT_KINDS.includes(value as GameEventSubjectKind);
}

const subjectFilter = (params: URLSearchParams): Effect.Effect<GameEventQueryInput["subject"], EventsApiInputError> => Effect.gen(function* () {
  const rawKind = params.get("subject_kind");
  const rawId = params.get("subject_id");
  if ((rawKind !== null) !== (rawId !== null)) {
    return yield* inputError("subject_kind and subject_id must be provided together");
  }
  if (rawKind === null || rawId === null) return undefined;
  const kind = yield* nonblankValue(rawKind, "subject_kind");
  if (!registeredSubjectKind(kind)) {
    return yield* inputError("subject_kind must be a registered game event subject kind");
  }
  return {
    kind,
    id: yield* nonblankValue(rawId, "subject_id"),
  };
});

const gameRequest = (url: URL, deps: EventsApiRouteDeps): Effect.Effect<{ gameId: string; stateDir: string }, EventsGameContextError | Rejected> => Effect.gen(function* () {
  const paths = yield* fromSync(() => deps.gameContext.requestPaths(url, { useDefaultGame: true }));
  const gameId = paths.game?.gameId.trim() ?? "";
  const stateDir = paths.game?.stateDir.trim() ?? "";
  if (!gameId || !stateDir || paths.usePathOverrides) {
    return yield* new EventsGameContextError({ message: "canonical game context unavailable" });
  }
  return { gameId, stateDir };
});

/** The object without its undefined values: a parameter the request left out is a missing key. */
type DefinedOnly<T> =
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] }
  & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };
const definedOnly = <T extends object>(value: T): DefinedOnly<T> =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as DefinedOnly<T>;

const pageOptions = (params: URLSearchParams): Effect.Effect<GameEventReconstructionPageOptions, EventsApiInputError> => Effect.gen(function* () {
  return definedOnly({
    afterSequence: yield* integerParam(params, "after_sequence", { minimum: 0 }),
    limit: yield* integerParam(params, "limit", {
      defaultValue: DEFAULT_EVENT_QUERY_LIMIT,
      minimum: 1,
      maximum: MAX_EVENT_QUERY_LIMIT,
    }),
  });
});

const listInput = (params: URLSearchParams, gameId: string): Effect.Effect<GameEventQueryInput, EventsApiInputError> => Effect.gen(function* () {
  const fromSequence = yield* integerParam(params, "from_sequence", { minimum: 0 });
  const toSequence = yield* integerParam(params, "to_sequence", { minimum: 0 });
  if (fromSequence !== undefined && toSequence !== undefined && fromSequence > toSequence) {
    return yield* inputError("from_sequence must be less than or equal to to_sequence");
  }
  return definedOnly({
    gameId,
    correlationId: yield* nonblankParam(params, "correlation_id"),
    subject: yield* subjectFilter(params),
    eventTypePrefix: yield* nonblankParam(params, "event_type_prefix"),
    fromSequence,
    toSequence,
    afterSequence: yield* integerParam(params, "after_sequence", { minimum: 0 }),
    limit: yield* integerParam(params, "limit", {
      defaultValue: DEFAULT_EVENT_QUERY_LIMIT,
      minimum: 1,
      maximum: MAX_EVENT_QUERY_LIMIT,
    }),
  });
});

const descendingListInput = (
  params: URLSearchParams,
  gameId: string,
): Effect.Effect<GameEventDescendingQueryInput, EventsApiInputError> => Effect.gen(function* () {
  for (const name of ["after_sequence", "from_sequence", "to_sequence"]) {
    if (params.has(name)) {
      return yield* inputError(`${name} cannot be used with order=desc`);
    }
  }
  return definedOnly({
    gameId,
    correlationId: yield* nonblankParam(params, "correlation_id"),
    subject: yield* subjectFilter(params),
    eventTypePrefix: yield* nonblankParam(params, "event_type_prefix"),
    beforeSequence: yield* integerParam(params, "before_sequence", { minimum: 0 }),
    limit: yield* integerParam(params, "limit", {
      defaultValue: DEFAULT_EVENT_QUERY_LIMIT,
      minimum: 1,
      maximum: MAX_EVENT_QUERY_LIMIT,
    }),
  });
});

const listOrder = (params: URLSearchParams): Effect.Effect<"asc" | "desc", EventsApiInputError> => Effect.gen(function* () {
  const order = params.get("order") ?? "asc";
  if (order !== "asc" && order !== "desc") {
    return yield* inputError('order must be "asc" or "desc"');
  }
  if (order !== "desc" && params.has("before_sequence")) {
    return yield* inputError("before_sequence requires order=desc");
  }
  return order;
});

/** A bad parameter answers 400 with its message; anything else the parse throws answers a generic 400. */
const parsed = <A>(parse: Effect.Effect<A, EventsApiInputError>, deps: EventsApiRouteDeps): Effect.Effect<A | Response, Rejected> =>
  tryCatch(parse, (error) => fromSync(() => error instanceof EventsApiInputError
    ? deps.json({ error: error.message }, { status: 400 })
    : deps.json({ error: "Invalid game event request" }, { status: 400 })));

/** A query validation error answers 400 with its message; any other read failure answers 500. */
const read = (load: () => unknown, deps: EventsApiRouteDeps): Effect.Effect<Response, Rejected> =>
  tryCatch(
    fromPromise(load).pipe(Effect.flatMap((data) => fromSync(() => deps.json(data)))),
    (error) => fromSync(() => error instanceof GameEventQueryValidationError
      ? deps.json({ error: error.message }, { status: 400 })
      : deps.json({ error: "Game event read failed" }, { status: 500 })),
  );

export function handleEventsApiRoute(
  req: Request,
  url: URL,
  deps: EventsApiRouteDeps,
): Promise<Response | null> {
  return runPromise(handleEventsApiRouteEffect(req, url, deps));
}

export const handleEventsApiRouteEffect = (
  req: Request,
  url: URL,
  deps: EventsApiRouteDeps,
): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  const listPath = "/api/events";
  const correlationsPath = "/api/events/correlations";
  const reconstructPath = "/api/events/reconstruct";
  if (
    url.pathname !== listPath &&
    url.pathname !== correlationsPath &&
    url.pathname !== reconstructPath
  ) return null;
  if (req.method !== "GET") {
    return yield* fromSync(() => deps.json(
      { error: "method not allowed" },
      { status: 405, headers: { Allow: "GET" } },
    ));
  }

  const unsafe = yield* parsed(rejectUnsafeReadParameters(url.searchParams), deps);
  if (unsafe instanceof Response) return unsafe;

  const request = yield* tryCatch(
    gameRequest(url, deps),
    () => fromSync(() => deps.json({ error: "Invalid game context" }, { status: 400 })),
  );
  if (request instanceof Response) return request;

  if (url.pathname === correlationsPath) {
    return yield* tryCatch(
      fromPromise(() => deps.listCorrelations(request.stateDir, request.gameId)).pipe(
        Effect.flatMap((correlations) => fromSync(() => deps.json({
          game_id: request.gameId,
          correlations,
        }))),
      ),
      (error) => fromSync(() => error instanceof GameEventQueryValidationError
        ? deps.json({ error: error.message }, { status: 400 })
        : deps.json({ error: "Game event read failed" }, { status: 500 })),
    );
  }

  if (url.pathname === reconstructPath) {
    const query = yield* parsed(Effect.gen(function* () {
      const correlationId = (yield* nonblankParam(url.searchParams, "correlation_id")) ?? "";
      if (!correlationId) return yield* inputError("correlation_id is required");
      return { correlationId, options: yield* pageOptions(url.searchParams) };
    }), deps);
    if (query instanceof Response) return query;
    return yield* read(() => deps.reconstructEvents(
      request.stateDir,
      request.gameId,
      query.correlationId,
      query.options,
    ), deps);
  }

  const order = yield* parsed(listOrder(url.searchParams), deps);
  if (order instanceof Response) return order;
  if (order === "desc") {
    const input = yield* parsed(descendingListInput(url.searchParams, request.gameId), deps);
    if (input instanceof Response) return input;
    return yield* read(() => deps.queryEventsDescending(request.stateDir, input), deps);
  }

  const input = yield* parsed(listInput(url.searchParams, request.gameId), deps);
  if (input instanceof Response) return input;
  return yield* read(() => deps.queryEvents(request.stateDir, input), deps);
});
