/**
 * The browser runner of the UI's Effect code. A ported function keeps its old
 * exported name, signature and Promise shape for the React UI: its body is an
 * Effect, and the old name runs it here. It reads no process environment and
 * imports no node builtin, so it is safe in the vite bundle.
 */
import { Cause, Data, Effect, Exit } from "effect";

/** Code outside the Effect core (fetch, JSON parsing) rejected or threw. `cause` is the reason, unchanged. */
export class Rejected extends Data.TaggedError("Rejected")<{ readonly cause: unknown }> {}

/** Await a Promise (or a plain value, as `await` does). A rejection fails with Rejected. */
export const fromPromise = <A>(evaluate: () => A): Effect.Effect<Awaited<A>, Rejected> =>
  Effect.tryPromise({ try: () => Promise.resolve(evaluate()), catch: (cause) => new Rejected({ cause }) });

/** The failure a facade caller sees: the error itself, or the reason of a Rejected. */
const reason = (cause: Cause.Cause<unknown>): unknown => {
  const error = Cause.squash(cause);
  return error instanceof Rejected ? error.cause : error;
};

/**
 * Run an Effect for a Promise caller. It resolves with the value, or rejects
 * with the failure as it was thrown or rejected before the port.
 */
export const runPromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(effect).then((exit) => (Exit.isSuccess(exit) ? exit.value : Promise.reject(reason(exit.cause))));

