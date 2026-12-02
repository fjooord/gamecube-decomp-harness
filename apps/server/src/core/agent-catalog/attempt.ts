import { Effect } from "effect";
import { tryCatch } from "@server/core/shared/run";

/** What `attempt` settles with: the value, or what the effect threw, rejected or failed with. */
export type Attempted<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly failure: unknown };

/**
 * `try { value = await body } catch (failure) { ... }` as data: the body's
 * value, or what it threw, rejected or failed with (a Rejected unwrapped to
 * its reason, as a catch clause saw it). Never fails.
 */
export const attempt = <A, E>(body: Effect.Effect<A, E>): Effect.Effect<Attempted<A>> =>
  tryCatch(
    Effect.map(body, (value): Attempted<A> => ({ ok: true, value })),
    (failure) => Effect.succeed<Attempted<A>>({ ok: false, failure }),
  );
