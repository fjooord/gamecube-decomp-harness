import { Data, Effect } from "effect";
import { runSync } from "@server/core/shared/run";

/** A scheduling command was asked to run against a run that is not active. */
export class RunNotSchedulable extends Data.TaggedError("RunNotSchedulable")<{
  readonly message: string;
  readonly runId: string;
  readonly status: string;
}> {}

export const assertSchedulableRunEffect = (
  run: { id: string; status: string },
  command: string,
): Effect.Effect<void, RunNotSchedulable> =>
  run.status === "active"
    ? Effect.void
    : Effect.fail(
        new RunNotSchedulable({
          message: `Run ${run.id} is ${run.status}; refusing to run ${command}. Start a fresh run or intentionally mark this run active before scheduling work.`,
          runId: run.id,
          status: run.status,
        }),
      );

export function assertSchedulableRun(run: { id: string; status: string }, command: string): void {
  runSync(assertSchedulableRunEffect(run, command));
}
