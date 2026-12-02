import { Effect, type Option } from "effect";
import { fromPromise, type Rejected } from "@server/core/shared/run";

/**
 * Start a call and await it for at most `timeoutMs`. A call still running at
 * the deadline is left to settle on its own (its rejection is ignored), and
 * the result is Option.none.
 */
export const awaitWithDeadline = <A>(start: () => Promise<A>, timeoutMs: number): Effect.Effect<Option.Option<A>, Rejected> =>
  fromPromise(start).pipe(Effect.timeoutOption(timeoutMs));
