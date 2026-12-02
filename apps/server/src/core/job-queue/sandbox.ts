import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Config, Console, Data, Effect, Option, Result, Schema } from "effect";
import { fromPromise, fromSync, Rejected, runPromise } from "@server/core/shared/run";
import { sharedSandboxCreateAdmission, type SandboxCreateAdmission } from "./sandbox-create-admission.js";

export const SandboxExecResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type SandboxExecResult = typeof SandboxExecResult.Type

export const SandboxResourceClass = Schema.Struct({
  cpu: Schema.mutableKey(Schema.Number),
  memoryGiB: Schema.mutableKey(Schema.Number),
  diskGiB: Schema.mutableKey(Schema.Number)
})
export type SandboxResourceClass = typeof SandboxResourceClass.Type

export const SandboxCreateParams = Schema.Struct({
  snapshot: Schema.mutableKey(Schema.String),
  labels: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  resources: Schema.mutableKey(SandboxResourceClass),
  ttlMinutes: Schema.mutableKey(Schema.Number),
  /** Build sandboxes expire on inactivity and delete upon stopping. */
  ephemeral: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
export type SandboxCreateParams = typeof SandboxCreateParams.Type

export interface SandboxHandle {
  readonly sandboxId: string;
  stop(): Promise<void>;
  start(): Promise<void>;
  exec(
    command: string[],
    opts: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
  ): Promise<SandboxExecResult>;
  uploadFile(localPath: string, remotePath: string): Promise<void>;
  downloadFile(remotePath: string, localPath: string): Promise<void>;
  readFile(remotePath: string): Promise<string>;
  writeFile(remotePath: string, content: string): Promise<void>;
}

export const SandboxDeleteReason = Schema.Literals(["settlement", "reap", "reconciliation", "provision_failure", "retry_reprovision"])
export type SandboxDeleteReason = typeof SandboxDeleteReason.Type

export interface SandboxProvider {
  create(params: SandboxCreateParams): Promise<SandboxHandle>;
  /** Confirms failed creates' held allocations gone (providers with create admission); never throws. */
  reconcileHeldAllocations?(): Promise<{ released: string[]; held: string[]; expired: string[] }>;
  get(sandboxId: string): Promise<SandboxHandle | null>;
  listByLabels(
    labels: Record<string, string>,
  ): Promise<Array<{ sandboxId: string; labels: Record<string, string> }>>;
  delete(sandboxId: string, reason: SandboxDeleteReason): Promise<void>;
}

const DaytonaExecResponse = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  stdout: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stderr: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type DaytonaExecResponse = typeof DaytonaExecResponse.Type

interface DaytonaFileSystem {
  uploadFile(source: string | Buffer, remotePath: string): Promise<void>;
  downloadFile(remotePath: string): Promise<Buffer>;
  downloadFile(remotePath: string, localPath: string): Promise<void>;
}

interface DaytonaProcess {
  createSession(sessionId: string): Promise<void>;
  executeSessionCommand(
    sessionId: string,
    request: { command: string; runAsync: false; suppressInputEcho: true },
    timeoutSeconds: number,
  ): Promise<DaytonaExecResponse>;
  deleteSession(sessionId: string): Promise<void>;
}

interface DaytonaSandbox {
  id: string;
  labels?: Record<string, string>;
  process: DaytonaProcess;
  fs: DaytonaFileSystem;
  stop(timeoutSeconds?: number): Promise<void>;
  start(timeoutSeconds?: number): Promise<void>;
  delete?(timeoutSeconds?: number, wait?: boolean): Promise<void>;
}

interface DaytonaClient {
  create(params: {
    snapshot: string;
    labels: Record<string, string>;
    autoStopInterval: number;
    autoDeleteInterval?: number;
    ttlMinutes: number;
  }, options?: { timeout?: number }): Promise<DaytonaSandbox>;
  get(sandboxId: string): Promise<DaytonaSandbox>;
  list(query: { labels: Record<string, string> }): unknown;
  delete?(sandbox: DaytonaSandbox, timeoutSeconds?: number, wait?: boolean): Promise<void>;
}

export type DaytonaClientFactory = (
  config: { apiKey: string },
) => DaytonaClient | Promise<DaytonaClient>;

export interface DaytonaSandboxProviderOptions {
  clientFactory?: DaytonaClientFactory;
  readApiKey?: () => string | undefined;
  /** Waits between retries of idempotent sandbox calls after a transient gateway failure. */
  transientRetryDelaysMs?: readonly number[];
  /**
   * Queues creates beyond the provider's quota or rate limit and retries their
   * refusals (sandbox-create-admission.ts). Defaults to the process-wide
   * admission; null disables it (a refusal then fails the create).
   */
  createAdmission?: SandboxCreateAdmission | null;
  /** Reuse one Daytona session per handle. Absent: read `ORCH_DAYTONA_SESSION_REUSE` at each command. */
  sessionReuse?: boolean;
}

const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [2_000, 5_000] as const;
// The SDK waits 60s for a new sandbox to start; under load Daytona regularly takes
// longer, and the timed-out sandbox is left behind to fail on its own.
const CREATE_START_TIMEOUT_SECONDS = 180;
// The gateway sometimes answers with its raw HTML error page instead of a JSON error.
// A create that outlives CREATE_START_TIMEOUT_SECONDS is a Daytona capacity stall; a fresh
// ephemeral create usually lands on a healthier runner.
const TRANSIENT_DAYTONA_FAILURE = /status code 50[234]\b|\b50[234] (?:Bad Gateway|Service Temporarily Unavailable|Service Unavailable|Gateway Time-out|Gateway Timeout)\b|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|Failed to create and start sandbox within \d+ seconds/i;

export function isTransientDaytonaFailure(error: unknown): boolean {
  return TRANSIENT_DAYTONA_FAILURE.test(error instanceof Error ? error.message : String(error));
}

/**
 * Retries an idempotent Daytona call through gateway blips (502/503/504,
 * dropped sockets). Command execution is not routed here: re-running a
 * command whose response was lost could apply it twice.
 */
const retryTransient = <T>(delaysMs: readonly number[], operation: Effect.Effect<T, Rejected>): Effect.Effect<T, Rejected> =>
  Effect.gen(function* () {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = yield* Effect.result(operation);
      if (Result.isSuccess(outcome)) return outcome.success;
      const delayMs = delaysMs[attempt];
      if (delayMs === undefined || !isTransientDaytonaFailure(outcome.failure.cause)) return yield* outcome.failure;
      yield* Effect.sleep(delayMs);
    }
  });

/** A command could not be built, timed out, ran without an exit code, or lost its session. */
export class SandboxExecError extends Data.TaggedError("SandboxExecError")<{ readonly message: string; readonly cause?: unknown }> {}
/** The Daytona provider is not configured (no API key) or its SDK lacks a call this code needs. */
export class DaytonaProviderError extends Data.TaggedError("DaytonaProviderError")<{ readonly message: string }> {}
/** A fake sandbox was used after delete or while stopped, or a fake file is missing. */
export class FakeSandboxError extends Data.TaggedError("FakeSandboxError")<{ readonly message: string }> {}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function shellCommand(
  command: string[],
  opts: { cwd?: string; env?: Record<string, string> },
): Effect.Effect<string, SandboxExecError> {
  if (!command.length) return Effect.fail(new SandboxExecError({ message: "sandbox exec requires a non-empty command" }));
  const env = Object.entries(opts.env ?? {}).map(([key, value]) => `${key}=${value}`);
  if ([...env, ...command, opts.cwd ?? ""].some((value) => value.includes("\0"))) {
    return Effect.fail(new SandboxExecError({ message: "sandbox command arguments must not contain NUL bytes" }));
  }
  const invocation = [env.length ? "env" : "", ...env.map(quote), ...command.map(quote)].filter(Boolean).join(" ");
  return Effect.succeed(opts.cwd ? `cd ${quote(opts.cwd)} && ${invocation}` : invocation);
}

/** Sandbox path a command claims (atomically, with `mkdir`) before it runs (see `isolatedShellCommand`). */
function execClaimPath(commandId: string): string {
  return `/tmp/orch-exec-${commandId}`;
}

/** Exit code and stderr marker of a command whose id another delivery already claimed: it did not run. */
const EXEC_CLAIM_LOST_EXIT = 75;
const execClaimLostMarker = (commandId: string) => `orch-exec-claimed ${commandId}`;

/**
 * `shellCommand` for a reused session: a subshell, so a `cd` never changes the
 * session's directory for the next command, and stdin from /dev/null, so a
 * command never reads the session's input stream. Its first act claims the
 * command id with `mkdir` (atomic: exactly one delivery of the same id can
 * create the directory); a delivery that loses the claim exits without
 * running. A replay reuses the id, so the original and its replay, in any
 * order or overlap, run the command at most once.
 */
function isolatedShellCommand(
  command: string[],
  opts: { cwd?: string; env?: Record<string, string> },
  commandId: string,
): Effect.Effect<string, SandboxExecError> {
  const lost = `{ echo ${quote(execClaimLostMarker(commandId))} >&2; exit ${EXEC_CLAIM_LOST_EXIT}; }`;
  return shellCommand(command, opts).pipe(
    Effect.map((inner) => `(mkdir ${quote(execClaimPath(commandId))} 2>/dev/null || ${lost}; ${inner}) </dev/null`),
  );
}

/** One reused Daytona session per sandbox handle (default on); "0" or "false" restores a session per command. */
export const DAYTONA_SESSION_REUSE_ENV = "ORCH_DAYTONA_SESSION_REUSE";
/** Idle sessions a handle keeps for reuse; concurrent commands beyond it get sessions deleted after use. */
const MAX_IDLE_SESSIONS = 4;
const SESSION_MISSING = /session\b[^\n]*\b(?:not found|does not exist|expired|ended|closed)|no such session/i;

/** Session reuse from the environment, read at each command. */
const sessionReuseFromEnv = Config.option(Config.String(DAYTONA_SESSION_REUSE_ENV)).pipe(
  Effect.map((raw) => {
    const value = Option.getOrUndefined(raw)?.trim().toLowerCase();
    return value !== "0" && value !== "false" && value !== "off";
  }),
  // An unreadable variable leaves the default: reuse on.
  Effect.orElseSucceed(() => true),
);

/** A reused session that is gone (sandbox restarted, session expired): the command never ran in it. */
function isSessionMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return isNotFound(error) || SESSION_MISSING.test(message);
}

function timeoutSeconds(timeoutMs: number): Effect.Effect<number, SandboxExecError> {
  return !Number.isFinite(timeoutMs) || timeoutMs <= 0
    ? Effect.fail(new SandboxExecError({ message: "sandbox exec timeoutMs must be a positive finite number" }))
    : Effect.succeed(Math.max(1, Math.ceil(timeoutMs / 1_000)));
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  return candidate.name === "DaytonaNotFoundError"
    || candidate.status === 404
    || candidate.statusCode === 404
    || candidate.response?.status === 404;
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

function defaultDaytonaClientFactory(config: { apiKey: string }): Promise<DaytonaClient> {
  const moduleName = "@daytonaio/sdk";
  return (import(moduleName) as Promise<{ Daytona: new (value: { apiKey: string }) => DaytonaClient }>)
    .then((sdk) => new sdk.Daytona(config));
}

class DaytonaSandboxHandle implements SandboxHandle {
  readonly sandboxId: string;
  /** Sessions free for the next command (reuse cuts a command from 3 API calls to 1). */
  private idleSessions: string[] = [];

  constructor(
    private readonly sandbox: DaytonaSandbox,
    private readonly retryDelaysMs: readonly number[] = DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
    private readonly sessionReuse: Effect.Effect<boolean> = sessionReuseFromEnv,
  ) {
    this.sandboxId = sandbox.id;
  }

  private retry<T>(operation: () => Promise<T>): Effect.Effect<T, Rejected> {
    return retryTransient(this.retryDelaysMs, fromPromise(operation));
  }

  stop(): Promise<void> {
    // A stopped sandbox loses its sessions.
    this.idleSessions = [];
    return runPromise(fromPromise(() => this.sandbox.stop(60)));
  }

  start(): Promise<void> {
    this.idleSessions = [];
    return runPromise(fromPromise(() => this.sandbox.start(60)));
  }

  private takeSession(): Effect.Effect<{ id: string; reused: boolean }, Rejected> {
    return Effect.suspend((): Effect.Effect<{ id: string; reused: boolean }, Rejected> => {
      const idle = this.idleSessions.pop();
      if (idle) return Effect.succeed({ id: idle, reused: true });
      const id = `orch-exec-${randomUUID()}`;
      return this.retry(() => this.sandbox.process.createSession(id)).pipe(Effect.as({ id, reused: false }));
    });
  }

  private releaseSession(sessionId: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.idleSessions.length >= MAX_IDLE_SESSIONS) return this.discardSession(sessionId);
      this.idleSessions.push(sessionId);
      return Effect.void;
    });
  }

  /** Best effort and not awaited: a session that failed or timed out may still be running its command. */
  private discardSession(sessionId: string): Effect.Effect<void> {
    return Effect.forkDetach(this.retry(() => this.sandbox.process.deleteSession(sessionId)).pipe(Effect.ignore)).pipe(Effect.asVoid);
  }

  exec(
    command: string[],
    opts: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
  ): Promise<SandboxExecResult> {
    return runPromise(Effect.gen({ self: this }, function* () {
      if (!(yield* this.sessionReuse)) return yield* this.execInFreshSession(command, opts);
      const commandId = randomUUID();
      const request = { command: yield* isolatedShellCommand(command, opts, commandId), runAsync: false as const, suppressInputEcho: true as const };
      const seconds = yield* timeoutSeconds(opts.timeoutMs);
      for (let attempt = 0; ; attempt += 1) {
        const session = yield* this.takeSession();
        const executed = yield* fromPromise(() => this.sandbox.process.executeSessionCommand(session.id, request, seconds)).pipe(Effect.result);
        if (Result.isFailure(executed)) {
          const error = executed.failure.cause;
          yield* this.discardSession(session.id);
          // Only a reused session that vanished is retried (once, on a fresh session), with the
          // same command id: the id claim lets at most one delivery run, even if the original was
          // accepted and starts late. Any other failure may have run it, so it is not re-run.
          if (session.reused && attempt === 0 && isSessionMissing(error)) continue;
          if (attempt > 0) {
            return yield* new SandboxExecError({
              message: `Daytona sandbox ${this.sandboxId}: the command's session ended and its replay failed; it may have run once: ${describe(error)}`,
              cause: error,
            });
          }
          return yield* executed.failure;
        }
        const result = executed.success;
        if (attempt > 0 && result.exitCode === EXEC_CLAIM_LOST_EXIT && (result.stderr ?? "").includes(execClaimLostMarker(commandId))) {
          // The original delivery claimed the id: it ran (or is running) in the closed session, result unknown.
          yield* this.releaseSession(session.id);
          return yield* new SandboxExecError({ message: `Daytona sandbox ${this.sandboxId}: the session ended after the command started; not re-run (it may have completed)` });
        }
        if (typeof result.exitCode !== "number") {
          yield* this.discardSession(session.id);
          return yield* new SandboxExecError({ message: `Daytona sandbox ${this.sandboxId} returned no exit code` });
        }
        yield* this.releaseSession(session.id);
        return {
          exitCode: result.exitCode,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      }
    }));
  }

  /** One session per command (create, run, delete): `ORCH_DAYTONA_SESSION_REUSE=0`. */
  private execInFreshSession(
    command: string[],
    opts: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
  ): Effect.Effect<SandboxExecResult, SandboxExecError | Rejected> {
    return Effect.gen({ self: this }, function* () {
      const sessionId = `orch-exec-${randomUUID()}`;
      yield* this.retry(() => this.sandbox.process.createSession(sessionId));
      const cleanup = this.retry(() => this.sandbox.process.deleteSession(sessionId));
      const run = Effect.gen({ self: this }, function* () {
        const shell = yield* shellCommand(command, opts);
        const seconds = yield* timeoutSeconds(opts.timeoutMs);
        const result = yield* fromPromise(() => this.sandbox.process.executeSessionCommand(
          sessionId,
          { command: shell, runAsync: false, suppressInputEcho: true },
          seconds,
        ));
        if (typeof result.exitCode !== "number") {
          return yield* new SandboxExecError({ message: `Daytona sandbox ${this.sandboxId} returned no exit code` });
        }
        return {
          exitCode: result.exitCode,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      });
      // A failed command keeps its own error; a cleanup failure fails only a command that succeeded.
      const executed = yield* Effect.result(run);
      if (Result.isFailure(executed)) {
        yield* Effect.ignore(cleanup);
        return yield* Effect.fail(executed.failure);
      }
      yield* cleanup;
      return executed.success;
    });
  }

  uploadFile(localPath: string, remotePath: string): Promise<void> {
    return runPromise(this.retry(() => this.sandbox.fs.uploadFile(localPath, remotePath)));
  }

  downloadFile(remotePath: string, localPath: string): Promise<void> {
    return runPromise(this.retry(() => this.sandbox.fs.downloadFile(remotePath, localPath)));
  }

  readFile(remotePath: string): Promise<string> {
    return runPromise(this.retry(() => this.sandbox.fs.downloadFile(remotePath)).pipe(Effect.map((content) => content.toString("utf8"))));
  }

  writeFile(remotePath: string, content: string): Promise<void> {
    return runPromise(this.retry(() => this.sandbox.fs.uploadFile(Buffer.from(content, "utf8"), remotePath)));
  }
}

function handle(sandbox: DaytonaSandbox, retryDelaysMs: readonly number[], sessionReuse: Effect.Effect<boolean>): SandboxHandle {
  return new DaytonaSandboxHandle(sandbox, retryDelaysMs, sessionReuse);
}

/** The Daytona list response, as an async iterable, an array, or a page of `items` or `sandboxes`. */
const collectSandboxes = (value: unknown): Effect.Effect<DaytonaSandbox[], DaytonaProviderError | Rejected> =>
  fromPromise(() => value).pipe(Effect.flatMap((resolved): Effect.Effect<DaytonaSandbox[], DaytonaProviderError | Rejected> => {
    if (resolved && typeof resolved === "object" && Symbol.asyncIterator in resolved) {
      return fromPromise(() => Array.fromAsync(resolved as AsyncIterable<DaytonaSandbox>));
    }
    if (Array.isArray(resolved)) return Effect.succeed(resolved as DaytonaSandbox[]);
    if (resolved && typeof resolved === "object") {
      const record = resolved as { items?: unknown; sandboxes?: unknown };
      const items = record.items ?? record.sandboxes;
      if (Array.isArray(items)) return Effect.succeed(items as DaytonaSandbox[]);
    }
    return Effect.fail(new DaytonaProviderError({ message: "Daytona list returned an unsupported response" }));
  }));

/** Label carrying one logical create's id on every attempt (provenance; see `DaytonaSandboxProvider.create`). */
export const SANDBOX_CREATE_REQUEST_LABEL = "orch_create_request";
/** Label carrying one allocation attempt's own id: cleanup and quota holds are keyed by it alone. */
export const SANDBOX_CREATE_ATTEMPT_LABEL = "orch_create_attempt";

export class DaytonaSandboxProvider implements SandboxProvider {
  private readonly clientFactory: DaytonaClientFactory;
  private readonly readApiKey: Effect.Effect<string | undefined, Config.ConfigError | Rejected>;
  private readonly retryDelaysMs: readonly number[];
  private readonly createAdmission: SandboxCreateAdmission | null;
  private readonly sessionReuse: Effect.Effect<boolean>;
  private clientPromise: Promise<DaytonaClient> | undefined;

  constructor(options: DaytonaSandboxProviderOptions = {}) {
    this.clientFactory = options.clientFactory ?? defaultDaytonaClientFactory;
    const readApiKey = options.readApiKey;
    this.readApiKey = readApiKey
      ? fromSync(readApiKey)
      : Config.option(Config.String("DAYTONA_API_KEY")).pipe(Effect.map(Option.getOrUndefined));
    this.retryDelaysMs = options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    this.sessionReuse = options.sessionReuse === undefined ? sessionReuseFromEnv : Effect.succeed(options.sessionReuse);
    this.createAdmission = options.createAdmission === undefined ? sharedSandboxCreateAdmission() : options.createAdmission;
    // Creates blocked behind held allocations ask the most recent provider to confirm them gone.
    this.createAdmission?.setHoldReconciler(() => this.reconcileHeldAllocations());
  }

  private client(): Effect.Effect<DaytonaClient, DaytonaProviderError | Config.ConfigError | Rejected> {
    return Effect.gen({ self: this }, function* () {
      const cached = this.clientPromise;
      if (cached) return yield* fromPromise(() => cached);
      const apiKey = (yield* this.readApiKey)?.trim();
      if (!apiKey) {
        return yield* new DaytonaProviderError({ message: "DAYTONA_API_KEY is required to use DaytonaSandboxProvider" });
      }
      // Every later call shares this one client; a factory throw rejects it.
      const created = Promise.resolve(apiKey).then((key) => this.clientFactory({ apiKey: key }));
      this.clientPromise = created;
      return yield* fromPromise(() => created);
    });
  }

  create(params: SandboxCreateParams): Promise<SandboxHandle> {
    return runPromise(this.createEffect(params));
  }

  private createEffect(params: SandboxCreateParams) {
    return Effect.gen({ self: this }, function* () {
      const client = yield* this.client();
      // The SDK allocates the sandbox before its proxy lookup and start wait, so
      // a refusal (429) or startup failure can arrive after an allocation. Every
      // allocation attempt carries its own immutable `orch_create_attempt` label
      // (beside the create's `orch_create_request`), and a failed attempt's
      // cleanup and quota hold are keyed by that attempt label alone: whoever
      // cleans up late (a stalled reconciler) can only ever delete that failed
      // attempt's sandbox, never a later attempt that succeeded.
      const requestId = randomUUID();
      /** Failed attempts whose allocations are not yet confirmed deleted. */
      const failedAttempts = new Set<string>();
      // Only ephemeral (build) sandboxes retry creation on a transient error: a duplicate left by a
      // lost response stops on inactivity and deletes itself. Worker sandboxes have their own
      // reprovision and reconciliation path.
      const createOnce = Effect.suspend(() => {
        const attemptId = randomUUID();
        return fromPromise(() => client.create({
          snapshot: params.snapshot,
          labels: { ...params.labels, [SANDBOX_CREATE_REQUEST_LABEL]: requestId, [SANDBOX_CREATE_ATTEMPT_LABEL]: attemptId },
          // Daytona API: "Cannot specify Sandbox resources when using a snapshot".
          autoStopInterval: params.ephemeral ? params.ttlMinutes : 0,
          ...(params.ephemeral ? { autoDeleteInterval: 0 } : {}),
          ttlMinutes: params.ttlMinutes,
        }, { timeout: CREATE_START_TIMEOUT_SECONDS })).pipe(Effect.tapError(() => Effect.sync(() => failedAttempts.add(attemptId))));
      });
      const createChecked = params.ephemeral ? retryTransient(this.retryDelaysMs, createOnce) : createOnce;
      const admission = this.createAdmission;
      // A failed attempt's allocation is deleted while the attempt still holds its admission slot.
      // If that cleanup fails, the allocation keeps a quota slot in the shared admission (keyed by
      // its attempt label) until a later cleanup, this create's retry or `reconcileHeldAllocations`,
      // confirms it gone; a concurrent create never doubles up on it.
      const confirmFailedAttemptsGone = Effect.gen({ self: this }, function* () {
        for (const attemptId of [...failedAttempts]) {
          yield* this.deleteAllocations(client, { [SANDBOX_CREATE_ATTEMPT_LABEL]: attemptId });
          failedAttempts.delete(attemptId);
          admission?.releaseHold(attemptId);
        }
      });
      const confirmOrHold = (when: string) => confirmFailedAttemptsGone.pipe(Effect.catch((failure) => {
        const cleanup = failure instanceof Rejected ? failure.cause : failure;
        return Effect.forEach([...failedAttempts], (attemptId) => {
          if (admission && !params.ephemeral) admission.holdAllocation(attemptId);
          return Console.warn(`[sandbox] ${when}: could not confirm its allocation deleted; it keeps a quota slot until reconciliation confirms it (label ${SANDBOX_CREATE_ATTEMPT_LABEL}=${attemptId}): ${describe(cleanup)}`);
        }, { discard: true });
      }));
      // Earlier failed creates' holds are confirmed gone (or expired) before this one queues.
      if (admission?.heldRequestIds().length) yield* this.reconcileHeldAllocationsEffect();
      const created = Effect.gen({ self: this }, function* () {
        // Refusals (quota, rate limit) are queued and retried; ephemeral build
        // sandboxes delete themselves and are not counted against the alive cap.
        const sandbox = admission
          ? (yield* admission.runEffect(
              createChecked.pipe(
                Effect.map((made) => ({ sandboxId: made.id, created: made })),
                Effect.tapError(() => confirmOrHold("a refused create")),
              ),
              {
                track: !params.ephemeral,
                beforeRetry: Effect.suspend(() =>
                  [...failedAttempts].some((attemptId) => admission.isHeld(attemptId)) ? confirmFailedAttemptsGone : Effect.void),
              },
            )).created
          : yield* createChecked;
        // Transiently failed attempts an ephemeral create retried past: best effort, by their own labels.
        if (failedAttempts.size > 0) yield* Effect.forkDetach(Effect.ignore(confirmFailedAttemptsGone));
        return handle(sandbox, this.retryDelaysMs, this.sessionReuse);
      });
      // Nothing is returned on a failure, so nothing this request allocated may stay alive.
      return yield* created.pipe(Effect.tapError(() => confirmOrHold("a failed create")));
    });
  }

  /**
   * Confirms the held allocations of failed creates gone: per held attempt
   * label, list, delete what is listed, and release the hold once nothing is
   * left. An attempt label names exactly one failed allocation attempt, so a
   * stalled run of this can never delete a later attempt that succeeded. Holds past their max age are released and reported. The run
   * loop's sandbox reconciliation and every create call this; it never throws.
   */
  reconcileHeldAllocations(): Promise<{ released: string[]; held: string[]; expired: string[] }> {
    return runPromise(this.reconcileHeldAllocationsEffect());
  }

  private reconcileHeldAllocationsEffect(): Effect.Effect<{ released: string[]; held: string[]; expired: string[] }> {
    return Effect.gen({ self: this }, function* () {
      const admission = this.createAdmission;
      const out = { released: [] as string[], held: [] as string[], expired: [] as string[] };
      if (!admission) return out;
      const client = yield* Effect.result(this.client());
      for (const attemptId of admission.heldRequestIds()) {
        const deletion = Result.isSuccess(client)
          ? this.deleteAllocations(client.success, { [SANDBOX_CREATE_ATTEMPT_LABEL]: attemptId })
          : Effect.fail(new DaytonaProviderError({ message: "no Daytona client" }));
        const deleted = yield* Effect.result(deletion);
        if (Result.isSuccess(deleted)) {
          admission.releaseHold(attemptId);
          out.released.push(attemptId);
        } else {
          out.held.push(attemptId);
          const failure = deleted.failure;
          yield* Console.warn(`[sandbox] held allocation ${SANDBOX_CREATE_ATTEMPT_LABEL}=${attemptId} still unconfirmed: ${describe(failure instanceof Rejected ? failure.cause : failure)}`);
        }
      }
      out.expired = admission.expireHolds();
      out.held = out.held.filter((attemptId) => !out.expired.includes(attemptId));
      return out;
    });
  }

  /** Deletes every sandbox carrying `attemptLabels` (the allocation of one failed attempt). */
  private deleteAllocations(client: DaytonaClient, attemptLabels: Record<string, string>): Effect.Effect<void, DaytonaProviderError | Rejected> {
    return Effect.gen(function* () {
      const allocated = yield* collectSandboxes(client.list({ labels: { ...attemptLabels } }));
      for (const sandbox of allocated) {
        yield* Console.warn(`[sandbox] deleting ${sandbox.id}: allocated by a create that was refused or failed after allocation`);
        yield* deleteSandboxVia(client, sandbox);
      }
    });
  }

  get(sandboxId: string): Promise<SandboxHandle | null> {
    return runPromise(this.client().pipe(
      Effect.flatMap((client) => retryTransient(this.retryDelaysMs, fromPromise(() => client.get(sandboxId)))),
      Effect.map((sandbox): SandboxHandle | null => handle(sandbox, this.retryDelaysMs, this.sessionReuse)),
      Effect.catchTag("Rejected", (error) => isNotFound(error.cause) ? Effect.succeed(null) : Effect.fail(error)),
    ));
  }

  listByLabels(
    labels: Record<string, string>,
  ): Promise<Array<{ sandboxId: string; labels: Record<string, string> }>> {
    return runPromise(this.client().pipe(
      Effect.flatMap((client) => collectSandboxes(client.list({ labels: { ...labels } }))),
      Effect.map((sandboxes) => sandboxes.map((sandbox) => ({
        sandboxId: sandbox.id,
        labels: { ...(sandbox.labels ?? {}) },
      }))),
    ));
  }

  delete(sandboxId: string, _reason: SandboxDeleteReason): Promise<void> {
    return runPromise(Effect.gen({ self: this }, function* () {
      const client = yield* this.client();
      const found = yield* fromPromise(() => client.get(sandboxId)).pipe(Effect.result);
      if (Result.isFailure(found)) {
        if (!isNotFound(found.failure.cause)) return yield* found.failure;
        this.createAdmission?.deleted(sandboxId);
        return;
      }
      yield* deleteSandboxVia(client, found.success);
      this.createAdmission?.deleted(sandboxId);
    }));
  }
}

/** Deletes one SDK sandbox, through the sandbox object or the client, whichever the SDK version has. */
const deleteSandboxVia = (client: DaytonaClient, sandbox: DaytonaSandbox): Effect.Effect<void, DaytonaProviderError | Rejected> => {
  const viaSandbox = sandbox.delete?.bind(sandbox);
  if (viaSandbox) return fromPromise(() => viaSandbox(60, true));
  const viaClient = client.delete?.bind(client);
  if (viaClient) return fromPromise(() => viaClient(sandbox, 60, true));
  return Effect.fail(new DaytonaProviderError({ message: "Daytona SDK does not expose sandbox deletion" }));
};

export const FakeSandboxExecCall = Schema.Struct({
  sandboxId: Schema.mutableKey(Schema.String),
  command: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  opts: Schema.mutableKey(Schema.Struct({ cwd: Schema.mutableKey(Schema.optionalKey(Schema.String)), env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String)))), timeoutMs: Schema.mutableKey(Schema.Number) }))
})
export type FakeSandboxExecCall = typeof FakeSandboxExecCall.Type

export const FakeSandboxRecord = Schema.Struct({
  sandboxId: Schema.mutableKey(Schema.String),
  labels: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  params: Schema.mutableKey(SandboxCreateParams)
})
export type FakeSandboxRecord = typeof FakeSandboxRecord.Type

export const FakeSandboxRuntimeState = Schema.Literals(["started", "stopped"])
export type FakeSandboxRuntimeState = typeof FakeSandboxRuntimeState.Type

export const FakeSandboxOperation = Schema.Literals(["stop", "start", "exec", "uploadFile", "downloadFile", "readFile", "writeFile"])
export type FakeSandboxOperation = typeof FakeSandboxOperation.Type

export const FakeSandboxOperationCall = Schema.Struct({
  sandboxId: Schema.mutableKey(Schema.String),
  operation: Schema.mutableKey(FakeSandboxOperation)
})
export type FakeSandboxOperationCall = typeof FakeSandboxOperationCall.Type

export const FakeSandboxDeletion = Schema.Struct({
  ...FakeSandboxRecord.fields,
  reason: Schema.mutableKey(SandboxDeleteReason)
})
export type FakeSandboxDeletion = typeof FakeSandboxDeletion.Type

type FakeExecScript =
  | SandboxExecResult
  | Error
  | ((call: FakeSandboxExecCall) => SandboxExecResult | Promise<SandboxExecResult>);

type FakeTransitionScript = Error | (() => void | Promise<void>);

interface FakeSandboxState extends FakeSandboxRecord {
  files: Map<string, Buffer>;
  deleted: boolean;
  state: FakeSandboxRuntimeState;
}

function cloneCreateParams(params: SandboxCreateParams): SandboxCreateParams {
  return {
    snapshot: params.snapshot,
    labels: { ...params.labels },
    resources: { ...params.resources },
    ttlMinutes: params.ttlMinutes,
  };
}

export class FakeSandboxProvider implements SandboxProvider {
  readonly createdSandboxes: FakeSandboxRecord[] = [];
  readonly deletedSandboxes: FakeSandboxDeletion[] = [];
  readonly execCalls: FakeSandboxExecCall[] = [];
  readonly uploadCalls: Array<{ sandboxId: string; localPath: string; remotePath: string }> = [];
  readonly downloadCalls: Array<{ sandboxId: string; remotePath: string; localPath: string }> = [];
  readonly stopCalls: Array<{ sandboxId: string }> = [];
  readonly startCalls: Array<{ sandboxId: string }> = [];
  readonly operationCalls: FakeSandboxOperationCall[] = [];
  private readonly sandboxes = new Map<string, FakeSandboxState>();
  private readonly execScripts: FakeExecScript[] = [];
  private readonly stopScripts: FakeTransitionScript[] = [];
  private readonly startScripts: FakeTransitionScript[] = [];
  private nextSandboxId = 1;

  scriptExec(...scripts: FakeExecScript[]): this {
    this.execScripts.push(...scripts);
    return this;
  }

  scriptStop(...scripts: FakeTransitionScript[]): this {
    this.stopScripts.push(...scripts);
    return this;
  }

  scriptStart(...scripts: FakeTransitionScript[]): this {
    this.startScripts.push(...scripts);
    return this;
  }

  sandboxState(sandboxId: string): FakeSandboxRuntimeState | null {
    const state = this.sandboxes.get(sandboxId);
    return state && !state.deleted ? state.state : null;
  }

  create(params: SandboxCreateParams): Promise<SandboxHandle> {
    const sandboxId = `sandbox-${this.nextSandboxId++}`;
    const saved = cloneCreateParams(params);
    const state: FakeSandboxState = {
      sandboxId,
      labels: { ...saved.labels },
      params: saved,
      files: new Map(),
      deleted: false,
      state: "started",
    };
    this.sandboxes.set(sandboxId, state);
    this.createdSandboxes.push({ sandboxId, labels: { ...state.labels }, params: cloneCreateParams(saved) });
    return Promise.resolve(this.fakeHandle(state));
  }

  get(sandboxId: string): Promise<SandboxHandle | null> {
    const state = this.sandboxes.get(sandboxId);
    return Promise.resolve(state && !state.deleted ? this.fakeHandle(state) : null);
  }

  listByLabels(
    labels: Record<string, string>,
  ): Promise<Array<{ sandboxId: string; labels: Record<string, string> }>> {
    return Promise.resolve([...this.sandboxes.values()]
      .filter((sandbox) => !sandbox.deleted)
      .filter((sandbox) => Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value))
      .map((sandbox) => ({ sandboxId: sandbox.sandboxId, labels: { ...sandbox.labels } })));
  }

  delete(sandboxId: string, reason: SandboxDeleteReason): Promise<void> {
    const state = this.sandboxes.get(sandboxId);
    if (!state || state.deleted) return Promise.resolve();
    state.deleted = true;
    this.deletedSandboxes.push({
      sandboxId,
      labels: { ...state.labels },
      params: cloneCreateParams(state.params),
      reason,
    });
    return Promise.resolve();
  }

  private assertLive(state: FakeSandboxState): Effect.Effect<void, FakeSandboxError> {
    return Effect.suspend(() => state.deleted
      ? Effect.fail(new FakeSandboxError({ message: `sandbox ${state.sandboxId} is deleted` }))
      : Effect.void);
  }

  private assertStarted(state: FakeSandboxState): Effect.Effect<void, FakeSandboxError> {
    return this.assertLive(state).pipe(Effect.andThen(Effect.suspend(() => state.state === "stopped"
      ? Effect.fail(new FakeSandboxError({ message: `sandbox ${state.sandboxId} is stopped` }))
      : Effect.void)));
  }

  /** A scripted Error stands for the provider rejecting the call, and reaches the caller unchanged. */
  private runTransitionScript(script: FakeTransitionScript | undefined): Effect.Effect<void, Rejected> {
    if (!script) return Effect.void;
    if (script instanceof Error) return Effect.fail(new Rejected({ cause: script }));
    return fromPromise(script);
  }

  private file(state: FakeSandboxState, remotePath: string): Effect.Effect<Buffer, FakeSandboxError> {
    return Effect.suspend(() => {
      const content = state.files.get(remotePath);
      return content ? Effect.succeed(content) : Effect.fail(new FakeSandboxError({ message: `sandbox file not found: ${remotePath}` }));
    });
  }

  private fakeHandle(state: FakeSandboxState): SandboxHandle {
    const provider = this;
    const transition = (operation: "stop" | "start", scripts: FakeTransitionScript[], calls: Array<{ sandboxId: string }>, next: FakeSandboxRuntimeState) =>
      runPromise(Effect.gen(function* () {
        yield* provider.assertLive(state);
        calls.push({ sandboxId: state.sandboxId });
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation });
        yield* provider.runTransitionScript(scripts.shift());
        yield* provider.assertLive(state);
        state.state = next;
      }));
    return {
      sandboxId: state.sandboxId,
      stop: () => transition("stop", this.stopScripts, this.stopCalls, "stopped"),
      start: () => transition("start", this.startScripts, this.startCalls, "started"),
      exec: (command, opts) => runPromise(Effect.gen(function* () {
        yield* provider.assertStarted(state);
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation: "exec" });
        const call: FakeSandboxExecCall = {
          sandboxId: state.sandboxId,
          command: [...command],
          opts: { ...opts, ...(opts.env ? { env: { ...opts.env } } : {}) },
        };
        provider.execCalls.push(call);
        const script = provider.execScripts.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
        if (script instanceof Error) return yield* new Rejected({ cause: script });
        const result = typeof script === "function" ? yield* fromPromise(() => script(call)) : script;
        return { ...result };
      })),
      uploadFile: (localPath, remotePath) => runPromise(Effect.gen(function* () {
        yield* provider.assertStarted(state);
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation: "uploadFile" });
        provider.uploadCalls.push({ sandboxId: state.sandboxId, localPath, remotePath });
        state.files.set(remotePath, yield* fromPromise(() => readFile(localPath)));
      })),
      downloadFile: (remotePath, localPath) => runPromise(Effect.gen(function* () {
        yield* provider.assertStarted(state);
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation: "downloadFile" });
        provider.downloadCalls.push({ sandboxId: state.sandboxId, remotePath, localPath });
        const content = yield* provider.file(state, remotePath);
        yield* fromPromise(() => writeFile(localPath, content));
      })),
      readFile: (remotePath) => runPromise(Effect.gen(function* () {
        yield* provider.assertStarted(state);
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation: "readFile" });
        return (yield* provider.file(state, remotePath)).toString("utf8");
      })),
      writeFile: (remotePath, content) => runPromise(Effect.gen(function* () {
        yield* provider.assertStarted(state);
        provider.operationCalls.push({ sandboxId: state.sandboxId, operation: "writeFile" });
        state.files.set(remotePath, Buffer.from(content, "utf8"));
      })),
    };
  }
}
