/**
 * Daytona client layer for the load test.
 *
 * The harness's own `DaytonaSandboxProvider` (job-queue/sandbox.ts) stays the
 * code under test: the runner only replaces its `clientFactory`. In dry-run
 * the client talks HTTP to `fake-daytona-server.ts` (one process, shared by the
 * orchestrator and every worker child); with `--live` it is the real SDK
 * client. Either way `instrumentClient` wraps it to count every API call,
 * label every sandbox with the load-test run id, and ask the cost guard before
 * any create.
 */
import type { DaytonaClientFactory } from "@server/core/job-queue/sandbox.js";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "@server/core/shared/run.js";
import { classifyCommand, parseSandboxCommandEffect } from "./commands.js";
import { failureOf } from "./effect-steps.js";
import { errorStatus, errorText, type EventSink, type ScaleEvent } from "./events.js";
import { Data, Effect, Option, Schema, Stream } from "effect"

/** Structural copies of the provider's private SDK shapes (sandbox.ts). */
export const ExecResponse = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  stdout: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stderr: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ExecResponse = typeof ExecResponse.Type
export interface ClientSandbox {
  id: string;
  labels?: Record<string, string>;
  process: {
    createSession(sessionId: string): Promise<void>;
    executeSessionCommand(sessionId: string, request: { command: string; runAsync: false; suppressInputEcho: true }, timeoutSeconds: number): Promise<ExecResponse>;
    deleteSession(sessionId: string): Promise<void>;
  };
  fs: {
    uploadFile(source: string | Buffer, remotePath: string): Promise<void>;
    downloadFile(remotePath: string, localPath?: string): Promise<Buffer | void>;
  };
  stop(timeoutSeconds?: number): Promise<void>;
  start(timeoutSeconds?: number): Promise<void>;
  delete?(timeoutSeconds?: number, wait?: boolean): Promise<void>;
}
export interface ClientShape {
  create(params: { snapshot: string; labels: Record<string, string>; autoStopInterval: number; autoDeleteInterval?: number; ttlMinutes: number }, options?: { timeout?: number }): Promise<ClientSandbox>;
  get(sandboxId: string): Promise<ClientSandbox>;
  list(query: { labels: Record<string, string> }): unknown;
  delete?(sandbox: ClientSandbox, timeoutSeconds?: number, wait?: boolean): Promise<void>;
}

/** Label keys the load test adds to every sandbox it creates (kill switch selector). */
export const SCALE_RUN_LABEL = "scale_run_id";
export const SCALE_PURPOSE_LABEL = "scale_purpose";

/** The fake server answered with an error status. Its name is the SDK's (`DaytonaNotFoundError` for a 404) so the provider classifies it the same. */
export class HttpStatusError extends Data.TaggedError("HttpStatusError")<{ readonly status: number; readonly message: string }> {
  override readonly name = this.status === 404 ? "DaytonaNotFoundError" : "DaytonaError";
}

const postEffect = <T>(baseUrl: string, path: string, body: unknown): Effect.Effect<T, HttpStatusError | Rejected> =>
  Effect.gen(function* () {
    const response = yield* fromPromise(() => fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    const text = yield* fromPromise(() => response.text());
    if (!response.ok) return yield* new HttpStatusError({ status: response.status, message: `Request failed with status code ${response.status}: ${text.slice(0, 300)}` });
    // The fake server's own JSON, typed by the endpoint the caller names.
    return (yield* fromSync(() => (text ? JSON.parse(text) : {}))) as T;
  });

/** A DaytonaClient that talks to the fake server. Behaves like the SDK at the provider's call sites. */
export function httpFakeClient(baseUrl: string): ClientShape {
  // Each method is a Promise facade the provider calls: one runner per call.
  const sandboxObject = (id: string, labels: Record<string, string>): ClientSandbox => ({
    id,
    labels,
    process: {
      createSession: (sessionId) => runPromise(postEffect(baseUrl, "/session/create", { id, sessionId }).pipe(Effect.asVoid)),
      executeSessionCommand: (sessionId, request, timeoutSeconds) =>
        runPromise(postEffect<ExecResponse>(baseUrl, "/session/exec", { id, sessionId, command: request.command, timeoutSeconds })),
      deleteSession: (sessionId) => runPromise(postEffect(baseUrl, "/session/delete", { id, sessionId }).pipe(Effect.asVoid)),
    },
    fs: {
      uploadFile: (source, remotePath) => runPromise(Effect.gen(function* () {
        const bytes = typeof source === "string" ? Buffer.from(yield* fromPromise(() => Bun.file(source).arrayBuffer())) : source;
        yield* postEffect(baseUrl, "/fs/upload", { id, remotePath, content: bytes.toString("base64") });
      })),
      downloadFile: ((remotePath: string, localPath?: string) => runPromise(Effect.gen(function* () {
        const { content } = yield* postEffect<{ content: string }>(baseUrl, "/fs/download", { id, remotePath });
        const bytes = Buffer.from(content, "base64");
        if (localPath) { yield* fromPromise(() => Bun.write(localPath, bytes)); return; }
        return bytes;
      }))) as ClientSandbox["fs"]["downloadFile"],
    },
    stop: () => runPromise(postEffect(baseUrl, "/sandbox/stop", { id }).pipe(Effect.asVoid)),
    start: () => runPromise(postEffect(baseUrl, "/sandbox/start", { id }).pipe(Effect.asVoid)),
    delete: () => runPromise(postEffect(baseUrl, "/sandbox/delete", { id }).pipe(Effect.asVoid)),
  });
  return {
    create: (params) => runPromise(
      postEffect<{ id: string; labels: Record<string, string> }>(baseUrl, "/sandbox/create", params).pipe(Effect.map((created) => sandboxObject(created.id, created.labels))),
    ),
    get: (sandboxId) => runPromise(
      postEffect<{ id: string; labels: Record<string, string> }>(baseUrl, "/sandbox/get", { id: sandboxId }).pipe(Effect.map((found) => sandboxObject(found.id, found.labels))),
    ),
    list: (query) => runPromise(
      postEffect<{ items: Array<{ id: string; labels: Record<string, string> }> }>(baseUrl, "/sandbox/list", query).pipe(
        Effect.map(({ items }) => items.map((item) => sandboxObject(item.id, item.labels))),
      ),
    ),
  };
}

/** The real SDK client (live only). The import is dynamic so dry-runs never load it. */
export const liveSdkClientEffect = (apiKey: string): Effect.Effect<ClientShape, Rejected> =>
  Effect.gen(function* () {
    const moduleName = "@daytonaio/sdk";
    const sdk = (yield* fromPromise(() => import(moduleName))) as { Daytona: new (value: { apiKey: string }) => ClientShape };
    return new sdk.Daytona({ apiKey });
  });

export function liveSdkClient(apiKey: string): Promise<ClientShape> {
  return runPromise(liveSdkClientEffect(apiKey));
}

/**
 * Cost guard as seen by a client: admission before create, accounting after
 * create/delete. Sandbox-minutes count from admission (startup included).
 */
export interface CreateAdmission {
  /** Admits one create; the returned reservation id (if any) is passed back on `created`/`release`. */
  admitCreate(purpose: string, requestId?: string | null): Promise<string | void>;
  created(sandboxId: string, purpose: string, reservationId?: string | void): Promise<void>;
  deleted(sandboxId: string): Promise<void>;
  /**
   * A create that failed after admission. `allocations` are the sandbox ids
   * it left behind (found by its attempt label), `[]` when it provably left
   * none, null when unknown; they stay counted until deleted.
   */
  release?(reservationId?: string | void, allocations?: string[] | null): void | Promise<void>;
  /** A list by a failed attempt's label returned `ids`: an unknown allocation is now known (or gone). */
  allocationsListed?(requestId: string, ids: string[]): void | Promise<void>;
}

/** The provider's per-attempt label (job-queue/sandbox.ts SANDBOX_CREATE_ATTEMPT_LABEL): one failed allocation attempt, never a later one. */
const CREATE_ATTEMPT_LABEL = "orch_create_attempt";

/** What a `list` answered: an array, an async iterable of sandboxes, or a page with `items`. */
const listedSandboxesEffect = (value: unknown): Effect.Effect<ClientSandbox[], Rejected> =>
  Effect.gen(function* () {
    const resolved: unknown = yield* fromPromise(() => value);
    if (Array.isArray(resolved)) return resolved as ClientSandbox[];
    if (resolved && typeof resolved === "object" && Symbol.asyncIterator in resolved) {
      return yield* Stream.runCollect(Stream.fromAsyncIterable(resolved as AsyncIterable<ClientSandbox>, (cause) => new Rejected({ cause })));
    }
    const items = (resolved as { items?: unknown } | null)?.items;
    return Array.isArray(items) ? items as ClientSandbox[] : [];
  });

// InstrumentOptions stays a TypeScript type: it uses the imported type EventSink.
export interface InstrumentOptions {
  sink: EventSink;
  scaleRunId: string;
  admission: CreateAdmission;
  /** Worker children never provision worker sandboxes; a create from one is a build sandbox. */
  defaultPurpose: string;
}

/** Wraps a client so every call is measured and every created sandbox carries the run label. */
export function instrumentClient(client: ClientShape, options: InstrumentOptions): ClientShape {
  const { sink } = options;
  const emit = (event: ScaleEvent) => Effect.sync(() => sink.emit(event));
  /** Runs `work` and records one `api` event with its time and outcome; the failure passes through unchanged. */
  const measure = <A, E>(op: string, sandboxId: string | undefined, work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const started = performance.now();
      const at = sandboxId === undefined ? {} : { sandboxId };
      return work.pipe(
        Effect.tap(() => emit({ kind: "api", op, ms: performance.now() - started, ok: true, ...at })),
        Effect.tapError((failure) => {
          const error = failureOf(failure);
          return emit({ kind: "api", op, ms: performance.now() - started, ok: false, status: errorStatus(error), error: errorText(error).slice(0, 300), ...at });
        }),
      );
    });
  const wrapSandbox = (sandbox: ClientSandbox): ClientSandbox => ({
    id: sandbox.id,
    ...(sandbox.labels === undefined ? {} : { labels: sandbox.labels }),
    process: {
      createSession: (sessionId) => runPromise(measure("session.create", sandbox.id, fromPromise(() => sandbox.process.createSession(sessionId)))),
      executeSessionCommand: (sessionId, request, timeoutSeconds) => runPromise(Effect.gen(function* () {
        // An unparsable command is still measured, as step "unparsed".
        const parsed = Option.getOrUndefined(yield* Effect.option(parseSandboxCommandEffect(request.command)));
        const step = parsed ? classifyCommand(parsed.argv) : "unparsed";
        const argv0 = parsed ? parsed.argv[0] ?? "" : "";
        const started = performance.now();
        return yield* measure("session.exec", sandbox.id, fromPromise(() => sandbox.process.executeSessionCommand(sessionId, request, timeoutSeconds))).pipe(
          Effect.tap((result) => emit({ kind: "exec", step, ms: performance.now() - started, exitCode: typeof result.exitCode === "number" ? result.exitCode : null, sandboxId: sandbox.id, argv0 })),
          Effect.tapError(() => emit({ kind: "exec", step, ms: performance.now() - started, exitCode: null, sandboxId: sandbox.id, argv0 })),
        );
      })),
      deleteSession: (sessionId) => runPromise(measure("session.delete", sandbox.id, fromPromise(() => sandbox.process.deleteSession(sessionId)))),
    },
    fs: {
      uploadFile: (source, remotePath) => runPromise(measure("fs.upload", sandbox.id, fromPromise(() => sandbox.fs.uploadFile(source, remotePath)))),
      downloadFile: ((remotePath: string, localPath?: string) =>
        runPromise(measure("fs.download", sandbox.id, fromPromise(() => localPath === undefined ? sandbox.fs.downloadFile(remotePath) : sandbox.fs.downloadFile(remotePath, localPath))))) as ClientSandbox["fs"]["downloadFile"],
    },
    stop: (timeoutSeconds) => runPromise(measure("sandbox.stop", sandbox.id, fromPromise(() => sandbox.stop(timeoutSeconds)))),
    start: (timeoutSeconds) => runPromise(measure("sandbox.start", sandbox.id, fromPromise(() => sandbox.start(timeoutSeconds)))),
    ...(sandbox.delete ? {
      delete: (timeoutSeconds?: number, wait?: boolean) => {
        const started = performance.now();
        const purpose = sandbox.labels?.[SCALE_PURPOSE_LABEL] ?? "unknown";
        return runPromise(tryCatch(
          measure("sandbox.delete", sandbox.id, fromPromise(() => sandbox.delete!(timeoutSeconds, wait))).pipe(
            Effect.andThen(() => emit({ kind: "sandbox", action: "delete", sandboxId: sandbox.id, ms: performance.now() - started, ok: true, purpose })),
            Effect.andThen(() => fromPromise(() => options.admission.deleted(sandbox.id))),
          ),
          (error) => emit({ kind: "sandbox", action: "delete", sandboxId: sandbox.id, ms: performance.now() - started, ok: false, purpose, error: errorText(error).slice(0, 300) }).pipe(
            Effect.andThen(Effect.fail(new Rejected({ cause: error }))),
          ),
        ));
      },
    } : {}),
  });
  return {
    create: (params, createOptions) => runPromise(Effect.gen(function* () {
      // Build sandboxes carry purpose=harness-build (validation/build/daytona.ts); worker ones do not.
      const purpose = params.labels.purpose === "harness-build" ? "build" : options.defaultPurpose;
      const requestId = params.labels[CREATE_ATTEMPT_LABEL] ?? null;
      const reservation = yield* fromPromise(() => options.admission.admitCreate(purpose, requestId));
      const labels = { ...params.labels, [SCALE_RUN_LABEL]: options.scaleRunId, [SCALE_PURPOSE_LABEL]: purpose };
      const started = performance.now();
      return yield* tryCatch(
        Effect.gen(function* () {
          const sandbox = yield* measure("sandbox.create", undefined, fromPromise(() => client.create({ ...params, labels }, createOptions)));
          yield* emit({ kind: "sandbox", action: "create", sandboxId: sandbox.id, ms: performance.now() - started, ok: true, purpose });
          yield* fromPromise(() => options.admission.created(sandbox.id, purpose, reservation));
          return wrapSandbox({ ...sandbox, labels: sandbox.labels ?? labels });
        }),
        (error) => Effect.gen(function* () {
          yield* emit({ kind: "sandbox", action: "create", sandboxId: "", ms: performance.now() - started, ok: false, purpose, error: errorText(error).slice(0, 300) });
          // The SDK allocates before its startup checks: what did this failed create leave behind? Unknown (null) when the list fails.
          const allocations: string[] | null = requestId
            ? yield* measure("sandbox.list", undefined, fromPromise(() => client.list({ labels: { [CREATE_ATTEMPT_LABEL]: requestId } }))).pipe(
              Effect.flatMap(listedSandboxesEffect),
              Effect.map((items) => items.map((item) => item.id)),
              Effect.orElseSucceed(() => null),
            )
            : null;
          yield* fromPromise(() => options.admission.release?.(reservation, allocations));
          return yield* Effect.fail(new Rejected({ cause: error }));
        }),
      );
    })),
    get: (sandboxId) => runPromise(measure("sandbox.get", sandboxId, fromPromise(() => client.get(sandboxId))).pipe(Effect.map(wrapSandbox))),
    // Listed sandboxes are wrapped, so a delete of one (e.g. a failed create's allocation) reaches the guard.
    list: (query) => runPromise(measure("sandbox.list", undefined, Effect.gen(function* () {
      const items = (yield* listedSandboxesEffect(client.list(query))).map(wrapSandbox);
      const requestId = query.labels?.[CREATE_ATTEMPT_LABEL];
      if (requestId) yield* fromPromise(() => options.admission.allocationsListed?.(requestId, items.map((item) => item.id)));
      return items;
    }))),
    ...(client.delete ? { delete: (sandbox: ClientSandbox, timeoutSeconds?: number, wait?: boolean) => runPromise(measure("client.delete", sandbox.id, fromPromise(() => client.delete!(sandbox, timeoutSeconds, wait)))) } : {}),
  };
}

/** A clientFactory for `new DaytonaSandboxProvider({ clientFactory })`. */
export function scaleClientFactory(base: () => Promise<ClientShape>, options: InstrumentOptions): DaytonaClientFactory {
  let client: Promise<ClientShape> | undefined;
  // Memoizes one client Promise for every caller: plain Promise glue with no failure of its own to type.
  return (async () => {
    client ??= base().then((value) => instrumentClient(value, options));
    return client;
  }) as unknown as DaytonaClientFactory;
}
