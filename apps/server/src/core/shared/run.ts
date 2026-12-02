/**
 * The edge between the Effect core and the code that still calls it with
 * Promises or plain calls. A ported function keeps its old exported name and
 * signature: its body is an Effect, and the old name runs it here, the one
 * runner of each facade. Unported code (a later slice, a library that throws)
 * is reached through `fromPromise` or `fromSync`, which carry a rejection or a
 * throw in the error channel as `Rejected`.
 */
import { Cause, ConfigProvider, Data, Effect, Exit } from "effect";

/** Unported code rejected or threw. `cause` is the reason, unchanged. */
export class Rejected extends Data.TaggedError("Rejected")<{ readonly cause: unknown }> {}

/** Await a Promise (or a plain value, as `await` does). A rejection fails with Rejected. */
export const fromPromise = <A>(evaluate: () => A): Effect.Effect<Awaited<A>, Rejected> =>
  Effect.tryPromise({ try: () => Promise.resolve(evaluate()), catch: (cause) => new Rejected({ cause }) });

/** Run a sync step that may throw. A throw fails with Rejected, holding what was thrown. */
export const fromSync = <A>(evaluate: () => A): Effect.Effect<A, Rejected> =>
  Effect.try({ try: evaluate, catch: (cause) => new Rejected({ cause }) });

/** The failure a facade caller sees: the error itself, or the reason of a Rejected. */
export const reason = (cause: Cause.Cause<unknown>): unknown => {
  const error = Cause.squash(cause);
  return error instanceof Rejected ? error.cause : error;
};

/**
 * `try { body } catch (e) { handler(e) }` for an Effect body: the handler gets
 * what the body threw, rejected or failed with (a Rejected unwrapped to its
 * reason), as a catch clause did.
 */
export const tryCatch = <A, E, B, E2>(
  body: Effect.Effect<A, E>,
  handler: (error: unknown) => Effect.Effect<B, E2>,
): Effect.Effect<A | B, E2> => body.pipe(Effect.catchCause((cause) => handler(reason(cause))));

/**
 * Config backed by the process environment as it is at each lookup. A
 * `fromEnv` provider copies the environment at its first lookup, so a variable
 * set later (config/local.env, an env patch for a session or a knowledge root,
 * a test) would not be seen by a later read in the same run. Each lookup here
 * takes a new copy, as the `process.env` reads before the port did.
 * An empty value counts as set, as it did for process.env.
 */
const liveEnv: ConfigProvider.ConfigProvider = ConfigProvider.make((path) =>
  Effect.suspend(() => ConfigProvider.fromEnv({ preserveEmptyStrings: true }).load(path)),
);

const withLiveEnv = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, ConfigProvider.ConfigProvider, liveEnv);

/**
 * Read Config from an explicit environment record (a caller's `env` argument),
 * in place of the process environment.
 */
export const withEnv = (env: Record<string, string | undefined>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }));

/**
 * Run an Effect for a Promise caller. It resolves with the value, or rejects
 * with the failure as it was thrown or rejected before the port.
 */
export const runPromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(withLiveEnv(effect)).then((exit) =>
    Exit.isSuccess(exit) ? exit.value : Promise.reject(reason(exit.cause)),
  );

/**
 * Run a sync Effect for a sync caller. It returns the value, or throws the
 * failure as it was thrown before the port (a Rejected is unwrapped).
 */
export const runSync = <A, E>(effect: Effect.Effect<A, E>): A =>
  Effect.runSync(withLiveEnv(effect).pipe(Effect.catch((error) => (error instanceof Rejected ? Effect.die(error.cause) : Effect.fail(error)))));
