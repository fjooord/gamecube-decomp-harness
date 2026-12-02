import { resolve } from "node:path";

import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameKnowledgeRootEffect } from "@server/core/knowledge/paths.js";
import { fromPromise, type Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Console, Effect, Option } from "effect";
import { openKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import { runLibrarianConsumer } from "./consumer.js";
import { awaitWithDeadline } from "../summarizer-job/deadline.js";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_STOP_MAX_WAIT_MS = 15_000;

export interface LibrarianLaneOptions {
  runId: string;
  globals: GlobalArgs;
  gameId?: string;
  concurrency?: number;
  intervalMs?: number;
  shouldClaim?: () => boolean;
  openKnowledgeStore?: (gameId: string) => KnowledgeStore;
  runConsumer?: typeof runLibrarianConsumer;
  log?: (message: string) => void;
}

/** What the lane loop and its stop function share. */
export interface LibrarianLaneControl {
  /** True once stop was requested; the loop ends after its current step. */
  readonly stopped: () => boolean;
  readonly signal: AbortSignal;
  /** Sleep that a stop request ends at once. */
  readonly sleep: (delayMs: number) => Effect.Effect<void>;
}

/** A lane control that `stop` ends: it aborts the signal and wakes a sleeping loop. */
export function librarianLaneControl(): LibrarianLaneControl & { stop: () => void } {
  const controller = new AbortController();
  let stopped = false;
  let wakeSleep: (() => void) | null = null;
  return {
    stopped: () => stopped,
    signal: controller.signal,
    sleep: (delayMs) => Effect.callback<void>((resume) => {
      if (stopped) {
        resume(Effect.void);
        return;
      }
      const timer = setTimeout(finish, delayMs);
      function finish(): void {
        clearTimeout(timer);
        wakeSleep = null;
        resume(Effect.void);
      }
      wakeSleep = finish;
    }),
    stop: () => {
      stopped = true;
      controller.abort();
      wakeSleep?.();
    },
  };
}

/**
 * The lane loop: drain the librarian queue, then sleep, until the control is
 * stopped. A failed drain is logged and retried after a long backoff; it never
 * ends the loop.
 */
export const runLibrarianConsumerLaneEffect = (
  store: KnowledgeStore,
  gameId: string,
  options: LibrarianLaneOptions,
  control: LibrarianLaneControl,
): Effect.Effect<void> => Effect.gen(function* () {
  const consume = options.runConsumer ?? runLibrarianConsumer;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const failedIds = new Set<string>();
  while (!control.stopped()) {
    if (options.shouldClaim?.() === false) {
      yield* control.sleep(intervalMs);
      continue;
    }

    yield* tryCatch(
      Effect.gen(function* () {
        const prsRoot = resolve(yield* gameKnowledgeRootEffect(gameId), "sources/code_context/past_prs/data/prs");
        const shouldClaim = options.shouldClaim;
        const summary = yield* fromPromise(() => consume(store, {
          runId: options.runId,
          globals: options.globals,
          concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
          signal: control.signal,
          ...(shouldClaim === undefined ? {} : { shouldClaim }),
          quiet: true,
          exclude: failedIds,
          prsRoot,
        }));
        for (const taskId of summary.failedTaskIds) failedIds.add(taskId);

        if (summary.passesRun > 0 || summary.tasksSplit > 0) {
          const validation = summary.validationGates ?? { clean: 0, retried: 0, warned: 0 };
          const message = `[librarian-consumer] drained: ${summary.passesRun} passes (${summary.passesApplied} applied, ${summary.passesFailed} failed), ${summary.tasksSplit} split; validation clean/retried/warned ${validation.clean}/${validation.retried}/${validation.warned}, ${summary.followUpsEnqueued ?? 0} follow-ups enqueued; ${summary.tasksRemaining} remaining`;
          const log = options.log;
          if (log === undefined) yield* Console.log(message);
          else yield* Effect.sync(() => log(message));
        }

        if (summary.aborted) {
          yield* Console.warn("[librarian-consumer] librarian pass aborted; retrying after backoff");
          yield* control.sleep(intervalMs * 10);
        } else if ((summary.passesRun === 0 && summary.tasksSplit === 0) || summary.paused || summary.stopped) {
          yield* control.sleep(intervalMs);
        }
      }),
      (error) => Console.error("[librarian-consumer] librarian pass failed", error).pipe(
        Effect.andThen(control.sleep(intervalMs * 10)),
      ),
    );
  }
});

/**
 * Wait up to `maxWaitMs` for the lane loop to end; close the store when it did,
 * else leave the in-flight pass running and warn.
 */
export const stopLibrarianConsumerLaneEffect = (
  store: KnowledgeStore,
  loop: Promise<void>,
  maxWaitMs: number,
): Effect.Effect<void, Rejected> => Effect.gen(function* () {
  const finished = Option.isSome(yield* awaitWithDeadline(() => loop, maxWaitMs));
  if (finished) {
    yield* Effect.sync(() => store.close());
    return;
  }
  yield* Console.warn(
    `[librarian-consumer] shutdown abandoned an in-flight librarian pass after ${maxWaitMs}ms`,
  );
});

export function startLibrarianConsumerLane(
  options: LibrarianLaneOptions,
): (stopOptions?: { maxWaitMs?: number }) => Promise<void> {
  const gameId = options.gameId ?? options.globals.game?.gameId ?? options.globals.gameId ?? "melee";
  const store = (options.openKnowledgeStore ?? ((id) => openKnowledgeStore({ gameId: id })))(gameId);
  const control = librarianLaneControl();
  // The loop outlives this call: it runs in the background until the returned stop function ends it.
  const loop = runPromise(runLibrarianConsumerLaneEffect(store, gameId, options, control));
  return (stopOptions = {}) => {
    control.stop();
    return runPromise(stopLibrarianConsumerLaneEffect(store, loop, stopOptions.maxWaitMs ?? DEFAULT_STOP_MAX_WAIT_MS));
  };
}
