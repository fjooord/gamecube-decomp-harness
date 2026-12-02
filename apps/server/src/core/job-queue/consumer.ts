import { Console, Data, Effect, Option } from "effect";
import { isStateStoreClosedError, type StateStore } from "@server/core/orchestrator-state";
import { fromPromise, fromSync, runPromise, tryCatch } from "@server/core/shared/run";
import type {
  ClaimToken,
  JobActor,
  JobKindDescriptor,
  JobQueueKernelOps,
  JobRecord,
  JobResult,
  TaskHandle,
  TaskOutcome,
} from "./types.js";

export interface JobConsumerOptions {
  intervalMs?: number;
  actor?: JobActor;
  runId?: string;
  now?: () => string;
  shouldClaim?: () => boolean;
  /**
   * Fires after a job is claimed and before its handler runs. Awaited, so an
   * observer can open a trace container the handler's own events belong to;
   * a rejection is logged and the job proceeds regardless.
   */
  onJobClaimed?: (job: JobRecord) => void | Promise<void>;
  onJobSettled?: (
    job: JobRecord,
    settle: { status: "succeeded" | "failed"; error?: string; outcome?: TaskOutcome },
  ) => void | Promise<void>;
  onFatalError?: (cause: unknown, context: { job: JobRecord | null; operation: string }) => void;
  settlementWarningMs?: number;
  settlementDrainTimeoutMs?: number;
}

export interface JobConsumerHandle {
  stop(): Promise<void>;
  inFlight(): number;
  cancelAll(): Promise<void>;
}

/** A dispatched task exited nonzero or timed out. The message carries the tail of its output. */
export class TaskFailedError extends Data.TaggedError("TaskFailedError")<{ readonly message: string; readonly outcome: TaskOutcome }> {}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function warnStaleWrite(job: JobRecord, operation: string, cause: unknown): void {
  console.warn(`Job consumer dropped ${job.jobId} after ${operation} failed: ${errorMessage(cause)}`);
}

/** Waits until every promise settles, as Promise.allSettled does; a rejection is dropped. */
const awaitAll = (work: Iterable<Promise<unknown>>): Effect.Effect<void> =>
  fromPromise(() => Promise.allSettled([...work])).pipe(Effect.ignore);

const TASK_FAILURE_OUTPUT_LIMIT = 1_500;

function taskFailureOutput(outcome: TaskOutcome): string {
  const withoutMoltenVkNoise = (output: string): string => output
    .split(/\r?\n/)
    .filter((line) => !/mvk-info|^\s+VK_/.test(line))
    .join("\n")
    .trim();
  const stderr = withoutMoltenVkNoise(outcome.stderr);
  const output = stderr || withoutMoltenVkNoise(outcome.stdout);
  return output.slice(-TASK_FAILURE_OUTPUT_LIMIT);
}

/** Start one serialized claimer which executes up to the descriptor's concurrency limit. */
export function startJobConsumer(
  store: StateStore,
  descriptor: JobKindDescriptor,
  kernel: JobQueueKernelOps,
  options: JobConsumerOptions = {},
): JobConsumerHandle {
  const intervalMs = options.intervalMs ?? 1_000;
  const settlementWarningMs = options.settlementWarningMs ?? 60_000;
  const settlementDrainTimeoutMs = options.settlementDrainTimeoutMs ?? 120_000;
  const actor = options.actor ?? "runner";
  const activeJobs = new Set<string>();
  const executionWork = new Set<Promise<void>>();
  const settlementWork = new Set<Promise<void>>();
  const dispatchedHandles = new Map<string, { handle: TaskHandle; cancel: (handle: TaskHandle) => Promise<void> }>();
  let stopped = false;
  let fatalNotified = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeTick: Promise<void> | null = null;

  const notifyFatal = (cause: unknown, operation: string, job: JobRecord | null = null): void => {
    if (!isStateStoreClosedError(cause)) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (fatalNotified) return;
    fatalNotified = true;
    options.onFatalError?.(cause, { job, operation });
  };

  const at = (): string => (options.now ?? (() => new Date().toISOString()))();

  const settled = (
    job: JobRecord,
    settle: { status: "succeeded" | "failed"; error?: string; outcome?: TaskOutcome },
  ): void => {
    if (!options.onJobSettled) return;
    const warning = setTimeout(() => {
      console.warn(`[job-consumer] settlement for ${job.jobId} still running after 60s (step: onJobSettled)`);
    }, settlementWarningMs);
    let work: Promise<void>;
    work = Promise.resolve()
      .then(() => options.onJobSettled?.(job, settle))
      .catch((cause) => {
        notifyFatal(cause, "settlement-hook", job);
        console.warn(`Job consumer ${descriptor.kind} settlement hook failed: ${errorMessage(cause)}`);
      })
      .finally(() => {
        clearTimeout(warning);
        settlementWork.delete(work);
      });
    settlementWork.add(work);
  };

  const drainSettlementWork = Effect.suspend(() => settlementWork.size === 0
    ? Effect.void
    : Effect.raceFirst(
        awaitAll(settlementWork),
        Effect.sleep(settlementDrainTimeoutMs),
      ).pipe(Effect.asVoid));

  const fail = (job: JobRecord, token: ClaimToken, cause: unknown): void => {
    notifyFatal(cause, "job-handler", job);
    const error = errorMessage(cause);
    const backoffMs = descriptor.backoff?.(job.attempts);
    const terminal = descriptor.terminalOnFailure?.(job, cause);
    try {
      kernel.failJob(store, token, error, {
        ...(backoffMs === undefined ? {} : { backoffMs }),
        ...(terminal === undefined ? {} : { terminal }),
        at: at(),
        actor,
      });
      settled(job, { status: "failed", error });
    } catch (writeCause) {
      notifyFatal(writeCause, "fail", job);
      warnStaleWrite(job, "fail", writeCause);
    }
  };

  const complete = (job: JobRecord, token: ClaimToken, result: JobResult, outcome?: TaskOutcome): void => {
    try {
      kernel.completeJob(store, token, result, {
        at: at(),
        actor,
        ...(descriptor.onComplete ? { onComplete: descriptor.onComplete } : {}),
      });
      settled(job, { status: "succeeded", ...(outcome ? { outcome } : {}) });
    } catch (cause) {
      notifyFatal(cause, "completion", job);
      warnStaleWrite(job, "completion", cause);
      if (!isStateStoreClosedError(cause)) {
        settled(job, { status: "failed", error: errorMessage(cause), ...(outcome ? { outcome } : {}) });
      }
    }
  };

  /** Runs one kernel write. A failed write (a stale token, a closed store) is reported and returns false. */
  const write = (job: JobRecord, operation: string, run: () => void, warn = true): boolean => {
    try {
      run();
      return true;
    } catch (cause) {
      notifyFatal(cause, operation, job);
      if (warn) warnStaleWrite(job, operation, cause);
      return false;
    }
  };

  const startHeartbeat = (job: JobRecord, token: ClaimToken, operation: string, everyMs: number) =>
    setInterval(() => {
      // A stale token means another consumer stole the expired lease; let that path proceed.
      write(job, operation, () => kernel.heartbeatJob(store, token, { leaseMs: descriptor.leaseMs, at: at() }), false);
    }, everyMs);

  const executeInline = (job: JobRecord, token: ClaimToken): Effect.Effect<void> => {
    const execution = descriptor.execution;
    if (execution.mode !== "inline") return Effect.void;
    return Effect.acquireUseRelease(
      Effect.sync(() => startHeartbeat(job, token, "inline-heartbeat", intervalMs)),
      () => tryCatch(
        fromPromise(() => execution.handler(job, { store, token })).pipe(
          Effect.map((result) => complete(job, token, result)),
        ),
        (cause) => Effect.sync(() => fail(job, token, cause)),
      ),
      (heartbeat) => Effect.sync(() => clearInterval(heartbeat)),
    );
  };

  const executeDispatched = (job: JobRecord, token: ClaimToken): Effect.Effect<void> => {
    const execution = descriptor.execution;
    if (execution.mode !== "dispatched") return Effect.void;
    // buildTask can queue for a while (sandbox create admission waits out a
    // provider quota): keep the claim's lease alive meanwhile, at a third of
    // the lease so a short build never writes a heartbeat.
    const submitTask = Effect.acquireUseRelease(
      Effect.sync(() => startHeartbeat(job, token, "build-heartbeat", Math.max(intervalMs, Math.floor(descriptor.leaseMs / 3)))),
      () => tryCatch(
        Effect.gen(function* () {
          const task = yield* fromPromise(() => execution.buildTask(job, { store, token }));
          const handle = yield* fromPromise(() => execution.executor.submit(task));
          dispatchedHandles.set(job.jobId, { handle, cancel: execution.executor.cancel.bind(execution.executor) });
          return Option.some(handle);
        }),
        (cause) => Effect.sync(() => { fail(job, token, cause); return Option.none<TaskHandle>(); }),
      ),
      (heartbeat) => Effect.sync(() => clearInterval(heartbeat)),
    );

    const awaitOutcome = (handle: TaskHandle) => Effect.gen(function* () {
      while (true) {
        const status = yield* fromPromise(() => execution.executor.poll(handle));
        if (status.state === "exited") break;
        yield* fromSync(() => descriptor.onPoll?.(job, { store }));
        if (!write(job, "heartbeat", () => kernel.heartbeatJob(store, token, { leaseMs: descriptor.leaseMs, at: at() }))) return;
        yield* Effect.sleep(intervalMs);
      }
      const outcome = yield* fromPromise(() => execution.executor.collect(handle));
      if (outcome.exitCode === 0 && !outcome.timedOut) {
        complete(job, token, { resultRef: null }, outcome);
        return;
      }
      const onTaskFailure = descriptor.onTaskFailure;
      if (onTaskFailure) {
        yield* tryCatch(fromPromise(() => onTaskFailure(job, outcome)), (cause) => {
          notifyFatal(cause, "task-failure-hook", job);
          return Console.warn(`Job consumer ${descriptor.kind} task failure hook failed: ${errorMessage(cause)}`);
        });
      }
      const output = taskFailureOutput(outcome);
      fail(job, token, new TaskFailedError({
        message: `Task failed: exitCode=${String(outcome.exitCode)} signal=${String(outcome.signal)} timedOut=${String(outcome.timedOut)}`
          + (output ? `\n${output}` : ""),
        outcome,
      }));
    });

    return Effect.gen(function* () {
      const submitted = yield* submitTask;
      if (Option.isNone(submitted)) return;
      const handle = submitted.value;
      if (!write(job, "mark-running", () => kernel.markJobRunning(store, token, { taskHandle: handle, at: at(), actor }))) {
        dispatchedHandles.delete(job.jobId);
        return;
      }
      yield* tryCatch(awaitOutcome(handle), (cause) => Effect.sync(() => fail(job, token, cause))).pipe(
        Effect.ensuring(Effect.sync(() => dispatchedHandles.delete(job.jobId))),
      );
    });
  };

  // Observing a claim must never cost the job. A hook that throws or hangs
  // rejects into the same warn-and-continue path a settlement hook does.
  const announceClaim = (job: JobRecord): Effect.Effect<void> => {
    const onJobClaimed = options.onJobClaimed;
    if (!onJobClaimed) return Effect.void;
    return tryCatch(fromPromise(() => onJobClaimed(job)), (cause) => {
      notifyFatal(cause, "claim-hook", job);
      return Console.warn(`Job consumer ${descriptor.kind} claim hook failed: ${errorMessage(cause)}`);
    }).pipe(Effect.asVoid);
  };

  const execute = (job: JobRecord, token: ClaimToken): Effect.Effect<void> =>
    announceClaim(job).pipe(
      Effect.andThen(descriptor.execution.mode === "inline" ? executeInline(job, token) : executeDispatched(job, token)),
    );

  const tick = (): void => {
    if (stopped || activeTick) return;
    activeTick = Promise.resolve()
      .then(() => {
        if (options.shouldClaim && !options.shouldClaim()) return;
        while (!stopped && activeJobs.size < descriptor.concurrencyLimit) {
          const claimed = kernel.claimNextJob(store, {
            kind: descriptor.kind,
            concurrencyLimit: descriptor.concurrencyLimit,
            leaseMs: descriptor.leaseMs,
            ...(options.runId !== undefined ? { runId: options.runId } : {}),
            at: at(),
            actor,
          });
          if (!claimed) break;
          activeJobs.add(claimed.job.jobId);
          // The claim tick is a timer callback, outside any Effect: each job runs on its own.
          const execution = runPromise(execute(claimed.job, claimed.token));
          executionWork.add(execution);
          void execution.finally(() => {
            activeJobs.delete(claimed.job.jobId);
            executionWork.delete(execution);
          });
        }
      })
      .catch((cause) => {
        notifyFatal(cause, "claim-tick");
        console.warn(`Job consumer ${descriptor.kind} tick failed: ${errorMessage(cause)}`);
      })
      .finally(() => {
        activeTick = null;
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };

  tick();
  const stop = (): Promise<void> => runPromise(Effect.gen(function* () {
    stopped = true;
    if (timer) clearTimeout(timer);
    const tickInFlight = activeTick;
    if (tickInFlight) yield* awaitAll([tickInFlight]);
    yield* awaitAll(executionWork);
    yield* drainSettlementWork;
  }));
  return {
    stop,
    inFlight: () => activeJobs.size,
    cancelAll: () => runPromise(Effect.gen(function* () {
      yield* awaitAll([...dispatchedHandles.values()].map(({ handle, cancel }) => cancel(handle)));
      yield* awaitAll(executionWork);
      yield* drainSettlementWork;
    })),
  };
}
