import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** The worker timeout options are missing, removed or not positive. */
export class WorkerTtlError extends Data.TaggedError("WorkerTtlError")<{ readonly message: string }> {}

export const CLAIM_TTL_GRACE_SECONDS = 1800;

export function workerTtlSeconds(globals: Pick<GlobalArgs, "agentTimeoutSeconds">, args: Map<string, string | true>): number {
  return runSync(workerTtlSecondsEffect(globals, args));
}

export const workerTtlSecondsEffect = (
  globals: Pick<GlobalArgs, "agentTimeoutSeconds">,
  args: Map<string, string | true>,
): Effect.Effect<number, WorkerTtlError> => {
  if (args.has("--ttl-seconds")) {
    return Effect.fail(new WorkerTtlError({ message: "--ttl-seconds has been removed; set --agent-timeout-seconds instead." }));
  }
  const seconds = globals.agentTimeoutSeconds;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
    return Effect.fail(new WorkerTtlError({ message: "--agent-timeout-seconds must be set to a positive worker timeout." }));
  }
  return Effect.succeed(Math.trunc(seconds) + CLAIM_TTL_GRACE_SECONDS);
};
