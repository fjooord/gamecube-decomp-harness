import type { SandboxExecResult, SandboxHandle } from "./sandbox.js";
import { Data, Effect, Fiber, Result, Schema } from "effect"
import { fromPromise, runPromise, runSync, type Rejected } from "@server/core/shared/run"

export interface SandboxSleepOptions {
  debounceMs: number;
  log?: (message: string) => void;
  now?: () => number;
  /** Waits between wake retries while Daytona still reports the previous stop in progress. */
  transitionRetryDelaysMs?: readonly number[];
}

export const SandboxSleepStats = Schema.Struct({
  stopCount: Schema.mutableKey(Schema.Number),
  startCount: Schema.mutableKey(Schema.Number),
  stoppedMs: Schema.mutableKey(Schema.Number),
  stopFailures: Schema.mutableKey(Schema.Number),
  startFailures: Schema.mutableKey(Schema.Number),
  lastTransitionAt: Schema.mutableKey(Schema.Number)
})
export type SandboxSleepStats = typeof SandboxSleepStats.Type

export interface SleepingSandboxHandle extends SandboxHandle {
  close(): Promise<void>;
  stats(): SandboxSleepStats;
}

const SandboxSleepState = Schema.Literals(["started", "stopPending", "stopping", "stopped", "starting", "closed"])
type SandboxSleepState = typeof SandboxSleepState.Type

const START_RETRY_DELAY_MS = 25;
// A stop can still be settling on Daytona's side when the next operation wakes the
// sandbox; those wakes need to wait out the transition rather than fail the worker.
const TRANSITION_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
const TRANSITIONAL_SANDBOX_STATE = /state change in progress|not in a (?:stoppable|startable) state/i;
// Daytona's proxy rejects the request before it reaches the container, so the
// operation never ran and is safe to repeat once the sandbox is awake again.
const SANDBOX_NOT_RUNNING = /failed to resolve container IP|Is the Sandbox started\?/i;

/** The handle is closed, a transition was asked for from a state it cannot start from, or the options are invalid. */
export class SandboxSleepError extends Data.TaggedError("SandboxSleepError")<{ readonly message: string }> {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class SandboxSleepController {
  private state: SandboxSleepState = "started";
  private activeOperations = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  /** The stop or start in flight. Every caller that waits for it joins this one fiber. */
  private transition: Fiber.Fiber<void, Rejected> | undefined;
  private stoppedAt: number | undefined;
  private closeRequested = false;
  private closePromise: Promise<void> | undefined;
  private readonly idleWaiters = new Set<() => void>();
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly transitionRetryDelaysMs: readonly number[];
  private readonly counters: SandboxSleepStats;

  constructor(
    private readonly handle: SandboxHandle,
    private readonly debounceMs: number,
    options: Pick<SandboxSleepOptions, "log" | "now" | "transitionRetryDelaysMs">,
  ) {
    this.now = options.now ?? Date.now;
    this.transitionRetryDelaysMs = options.transitionRetryDelaysMs ?? TRANSITION_RETRY_DELAYS_MS;
    this.log = options.log ?? (() => undefined);
    this.counters = {
      stopCount: 0,
      startCount: 0,
      stoppedMs: 0,
      stopFailures: 0,
      startFailures: 0,
      lastTransitionAt: this.now(),
    };
  }

  private setState(state: SandboxSleepState, at = this.now()): void {
    this.state = state;
    this.counters.lastTransitionAt = at;
  }

  private closedError(): SandboxSleepError {
    return new SandboxSleepError({ message: `sleeping sandbox handle ${this.handle.sandboxId} is closed` });
  }

  private assertOpen(): Effect.Effect<void, SandboxSleepError> {
    return Effect.suspend(() => this.closeRequested || this.state === "closed" ? Effect.fail(this.closedError()) : Effect.void);
  }

  /** Waits for the transition in flight, if any. */
  private awaitTransition(): Effect.Effect<void, Rejected> {
    return Effect.suspend(() => this.transition ? Fiber.join(this.transition) : Effect.void);
  }

  /** Runs `body` as the transition in flight, on its own fiber, and waits for it. */
  private startTransition(body: Effect.Effect<void, Rejected>): Effect.Effect<void, Rejected> {
    return Effect.gen({ self: this }, function* () {
      let fiber: Fiber.Fiber<void, Rejected> | undefined;
      fiber = yield* Effect.forkDetach(body.pipe(
        Effect.ensuring(Effect.sync(() => { if (fiber !== undefined && this.transition === fiber) this.transition = undefined; })),
      ));
      this.transition = fiber;
      return yield* Fiber.join(fiber);
    });
  }

  private cancelPendingStop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.state === "stopPending") this.setState("started");
  }

  private armPendingStop(): void {
    if (this.closeRequested || this.activeOperations !== 0 || this.state !== "started") return;
    this.setState("stopPending");
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.closeRequested || this.activeOperations !== 0 || this.state !== "stopPending") return;
      // A timer callback, outside any Effect: the stop runs on its own and never fails.
      void runPromise(this.beginStop());
    }, this.debounceMs);
  }

  private beginStop(): Effect.Effect<void, SandboxSleepError | Rejected> {
    return Effect.suspend((): Effect.Effect<void, SandboxSleepError | Rejected> => {
      if (this.state === "stopping" && this.transition) return Fiber.join(this.transition);
      if (this.state === "stopped") return Effect.void;
      if (this.state !== "started" && this.state !== "stopPending") {
        return Effect.fail(new SandboxSleepError({ message: `cannot stop sandbox ${this.handle.sandboxId} while ${this.state}` }));
      }

      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = undefined;
      }
      this.setState("stopping");
      return this.startTransition(fromPromise(() => this.handle.stop()).pipe(
        Effect.match({
          onSuccess: () => {
            this.counters.stopCount += 1;
            const at = this.now();
            this.stoppedAt = at;
            this.setState("stopped", at);
          },
          onFailure: (error) => {
            this.counters.stopFailures += 1;
            this.log(`sandbox sleep stop failed for ${this.handle.sandboxId}: ${errorMessage(error.cause)}`);
            this.setState("started");
          },
        }),
      ));
    });
  }

  private beginStart(): Effect.Effect<void, SandboxSleepError | Rejected> {
    return Effect.suspend((): Effect.Effect<void, SandboxSleepError | Rejected> => {
      if (this.state === "starting" && this.transition) return Fiber.join(this.transition);
      if (this.state === "started") return Effect.void;
      if (this.state !== "stopped") {
        return Effect.fail(new SandboxSleepError({ message: `cannot start sandbox ${this.handle.sandboxId} while ${this.state}` }));
      }

      const at = this.now();
      if (this.stoppedAt !== undefined) {
        this.counters.stoppedMs += Math.max(0, at - this.stoppedAt);
        this.stoppedAt = undefined;
      }
      this.setState("starting", at);
      return this.startTransition(Effect.gen({ self: this }, function* () {
        let lastError: Rejected | undefined;
        let transitionWaits = 0;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0) yield* Effect.sleep(START_RETRY_DELAY_MS);
          const started = yield* fromPromise(() => this.handle.start()).pipe(Effect.result);
          if (Result.isSuccess(started)) {
            this.counters.startCount += 1;
            this.setState("started");
            return;
          }
          lastError = started.failure;
          const message = errorMessage(started.failure.cause);
          this.counters.startFailures += 1;
          this.log(`sandbox sleep start attempt ${attempt + 1} failed for ${this.handle.sandboxId}: ${message}`);
          // A transitional state does not use up an ordinary retry; it waits for the transition.
          const transitionDelay = this.transitionRetryDelaysMs[transitionWaits];
          if (transitionDelay !== undefined && TRANSITIONAL_SANDBOX_STATE.test(message)) {
            transitionWaits += 1;
            attempt -= 1;
            yield* Effect.sleep(transitionDelay);
          }
        }

        const stoppedAt = this.now();
        this.stoppedAt = stoppedAt;
        this.setState("stopped", stoppedAt);
        // Two attempts ran, so the loop set lastError.
        if (lastError) return yield* lastError;
      }));
    });
  }

  private ensureStarted(): Effect.Effect<void, SandboxSleepError | Rejected> {
    return Effect.gen({ self: this }, function* () {
      this.cancelPendingStop();
      while (true) {
        yield* this.assertOpen();
        if (this.state === "started") return;
        if (this.state === "stopPending") {
          this.cancelPendingStop();
          continue;
        }
        if (this.state === "stopping") {
          yield* this.awaitTransition();
          continue;
        }
        if (this.state === "stopped") {
          yield* this.beginStart();
          return;
        }
        if (this.state === "starting") {
          yield* this.awaitTransition();
          return;
        }
        return yield* this.closedError();
      }
    });
  }

  private finishOperation(): void {
    this.activeOperations -= 1;
    if (this.activeOperations !== 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
    this.armPendingStop();
  }

  private operation<T>(run: () => Promise<T>): Promise<T> {
    return runPromise(Effect.gen({ self: this }, function* () {
      for (let attempt = 0; ; attempt += 1) {
        yield* this.assertOpen();
        this.cancelPendingStop();
        while (true) {
          yield* this.ensureStarted();
          yield* this.assertOpen();
          if (this.state !== "started") continue;
          this.activeOperations += 1;
          break;
        }
        const outcome = yield* fromPromise(run).pipe(
          Effect.result,
          Effect.ensuring(Effect.sync(() => this.finishOperation())),
        );
        if (Result.isSuccess(outcome)) return outcome.success;
        const message = errorMessage(outcome.failure.cause);
        if (attempt > 0 || !SANDBOX_NOT_RUNNING.test(message)) return yield* outcome.failure;
        // A stop that timed out can still complete on Daytona's side after this
        // controller assumed the sandbox stayed started. Wake it and retry once.
        this.log(`sandbox ${this.handle.sandboxId} was not running for an operation; waking it and retrying: ${message}`);
        this.markStoppedAfterNotRunning();
      }
    }));
  }

  private markStoppedAfterNotRunning(): void {
    this.cancelPendingStop();
    if (this.state !== "started") return;
    const at = this.now();
    this.stoppedAt = at;
    this.setState("stopped", at);
  }

  private waitUntilIdle(): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      if (this.activeOperations === 0) resume(Effect.void);
      else this.idleWaiters.add(() => resume(Effect.void));
    });
  }

  stop(): Promise<void> {
    return runPromise(Effect.gen({ self: this }, function* () {
      yield* this.assertOpen();
      this.cancelPendingStop();

      while (true) {
        yield* this.waitUntilIdle();
        yield* this.assertOpen();
        this.cancelPendingStop();
        if (this.activeOperations !== 0) continue;
        if (this.state === "stopped") return;
        if (this.state === "stopping") {
          yield* this.awaitTransition();
          return;
        }
        if (this.state === "starting") {
          yield* this.awaitTransition();
          yield* this.assertOpen();
          continue;
        }
        if (this.state === "started") {
          yield* this.beginStop();
          return;
        }
        if (this.state === "stopPending") {
          this.cancelPendingStop();
          continue;
        }
        return yield* this.closedError();
      }
    }));
  }

  start(): Promise<void> {
    return runPromise(Effect.gen({ self: this }, function* () {
      yield* this.assertOpen();
      this.cancelPendingStop();
      yield* this.ensureStarted();
    }));
  }

  exec(
    command: string[],
    opts: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
  ): Promise<SandboxExecResult> {
    return this.operation(() => this.handle.exec(command, opts));
  }

  uploadFile(localPath: string, remotePath: string): Promise<void> {
    return this.operation(() => this.handle.uploadFile(localPath, remotePath));
  }

  downloadFile(remotePath: string, localPath: string): Promise<void> {
    return this.operation(() => this.handle.downloadFile(remotePath, localPath));
  }

  readFile(remotePath: string): Promise<string> {
    return this.operation(() => this.handle.readFile(remotePath));
  }

  writeFile(remotePath: string, content: string): Promise<void> {
    return this.operation(() => this.handle.writeFile(remotePath, content));
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.state === "closed") return Promise.resolve();
    this.closeRequested = true;
    this.cancelPendingStop();
    this.closePromise = runPromise(this.awaitTransition().pipe(
      Effect.ignore,
      Effect.andThen(Effect.sync(() => this.setState("closed"))),
    ));
    return this.closePromise;
  }

  stats(): SandboxSleepStats {
    return { ...this.counters };
  }
}

export function wrapSandboxHandleWithSleep(
  handle: SandboxHandle,
  options: SandboxSleepOptions,
): SleepingSandboxHandle {
  return runSync(wrapSandboxHandleWithSleepEffect(handle, options));
}

const wrapSandboxHandleWithSleepEffect = (
  handle: SandboxHandle,
  options: SandboxSleepOptions,
): Effect.Effect<SleepingSandboxHandle, SandboxSleepError> =>
  !Number.isFinite(options.debounceMs) || options.debounceMs < 0
    ? Effect.fail(new SandboxSleepError({ message: "sandbox sleep debounceMs must be a non-negative finite number" }))
    : Effect.sync(() => sleepingHandle(handle, new SandboxSleepController(handle, options.debounceMs, options)));

function sleepingHandle(handle: SandboxHandle, controller: SandboxSleepController): SleepingSandboxHandle {
  return {
    sandboxId: handle.sandboxId,
    stop: () => controller.stop(),
    start: () => controller.start(),
    exec: (command, opts) => controller.exec(command, opts),
    uploadFile: (localPath, remotePath) => controller.uploadFile(localPath, remotePath),
    downloadFile: (remotePath, localPath) => controller.downloadFile(remotePath, localPath),
    readFile: (remotePath) => controller.readFile(remotePath),
    writeFile: (remotePath, content) => controller.writeFile(remotePath, content),
    close: () => controller.close(),
    stats: () => controller.stats(),
  };
}
