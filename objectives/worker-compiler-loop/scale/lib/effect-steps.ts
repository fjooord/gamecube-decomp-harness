/**
 * Small Effect steps the load-test scripts share: an optional environment
 * read, the original reason of a failure, and `try { } finally { }` for an
 * Effect body. The runners themselves are the server's (core/shared/run.ts).
 */
import { Config, Effect, Exit, Option } from "effect";
import { Rejected } from "@server/core/shared/run.js";

/** An environment variable, or undefined when it is not set (an empty value counts as set). */
export const optionalEnv = (name: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    return Option.getOrUndefined(yield* Config.option(Config.String(name)));
  }).pipe(Effect.orDie);

/** What a failed step threw or rejected with: the cause of a Rejected, else the error itself. */
export const failureOf = (error: unknown): unknown => (error instanceof Rejected ? error.cause : error);

/** `try { body } finally { finalizer }`, where a failed finalizer fails the whole, as a throwing finally block did. */
export const tryFinally = <A, E, E2>(body: Effect.Effect<A, E>, finalizer: Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  Effect.exit(body).pipe(
    Effect.flatMap((exit) => finalizer.pipe(Effect.andThen(Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))),
  );
